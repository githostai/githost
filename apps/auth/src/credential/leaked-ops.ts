// Credentials found where they leaked (docs/contributing/secrets.md): in a
// transcript, or in a write a repository would publish. At the account they belong to, by their
// hashes (SHA-256 hex of the text, as the Token table keeps them): each live one ends at once, and
// its holder hears where it was found, by its name and id, never its text. A hash that names no live
// credential here is counted and nothing more, so a string that only looks like a token tells no
// one anything.
//
// Which ones end here: personal tokens (ghp_), web sessions (gho_), agents' session tokens, codespaces' credentials (ghm_), and
// connector access and refresh tokens (ghu_, ghr_), whose whole connection ends with every token it
// issued, as giving one back does.
//
// A computer's key (ghn_) isn't ended: that would cut off every agent on it, with their unpushed work.
// Its owner is told where it was found and that it still works, and the computer's page says how to end
// it. A CI job's token (ghs_) has another shape, isn't looked for, and is refused once its job ends.
//
// Nothing is logged of a credential but its id.
import * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as CodespaceActOps from "../codespace/codespace-act-ops.ts";
import * as CodespaceSql from "../codespace/codespace-sql.ts";
import * as ConnectorOps from "../connector/connector-ops.ts";
import * as ConnectorSql from "../connector/connector-sql.ts";
import * as LineageSql from "../lineage/lineage-sql.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import type * as Runner from "../runner/runner.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import { signService } from "../sign.ts";
import type * as CredentialActor from "./credential-actor.ts";
import * as CredentialClient from "./credential-client.ts";
import * as Credential from "./credential.ts";
import * as CredentialOps from "./credential-ops.ts";
import * as CredentialSql from "./credential-sql.ts";

/** Most hashes one call ends: a write's or an append's MAX_LEAKS. */
const MAX_LEAKED_HASHES = 32;

/** Where a person's ways to sign in are, each a leak added marked, and what sends them there. */
const METHODS_PAGE = "/settings/sign-in";
const CHECK_METHODS =
  "Check your sign-in methods: any account linked from it is marked there.";

/** Longest `where` a caller may give: a repository, a commit and a path, or a session. */
const MAX_WHERE = 400;

/** Most ids one ask names. */
const MAX_ASKED = 1000;

function parseLeakedBody(body: unknown): Credential.LeakedBody {
  const hashes: unknown = AccountOps.isRecord(body)
    ? body["hashes"]
    : undefined;
  const where: unknown = AccountOps.isRecord(body) ? body["where"] : undefined;
  const kept: unknown = AccountOps.isRecord(body) ? body["kept"] : undefined;
  if (
    !Array.isArray(hashes) ||
    hashes.length === 0 ||
    hashes.length > MAX_LEAKED_HASHES ||
    !hashes.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))
  )
    throw new HttpError({ status: 422, type: "invalid", message: "hashes" });
  if (
    typeof where !== "string" ||
    where.length === 0 ||
    where.length > MAX_WHERE
  )
    throw new HttpError({ status: 422, type: "invalid", message: "where" });
  if (typeof kept !== "boolean")
    throw new HttpError({ status: 422, type: "invalid", message: "kept" });
  return {
    hashes: hashes.filter((h): h is string => typeof h === "string"),
    where,
    kept,
  };
}

/** POST /leaked/asked's body: 422 when malformed. A person has ten ways in, each with a line at most. */
function parseAsked(body: unknown): Credential.LeakedAsked {
  const ids: unknown = AccountOps.isRecord(body) ? body["ids"] : undefined;
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_ASKED ||
    !ids.every((id) => typeof id === "string" && id.length <= 64)
  )
    throw new HttpError({ status: 422, type: "invalid", message: "ids" });
  return { ids: ids.map(String) };
}

/** Tokens, and connected apps, a leak ends at a time, past those its own revoke does. */
const LEAK_PAGE = 20;

/**
 * What came from `id`, a token, a connection or a web session here that leaked, by way of any browser: the
 * tokens, apps, codespaces and browsers it leads to end, as nobody's act. The ways to sign in it added are in
 * the signin database, and are refused as they're used (LineageOps.requireNotPaused).
 */
function endFrom(context: Account.Context, id: string, now: number): void {
  const { sql, entity } = context;
  const act = crypto.randomUUID();
  const ended = AuditActs.act(
    context,
    {
      actor: Audit.NOBODY,
      now,
      act,
      from: { act: null, why: "credential-leaked" },
    },
    () => {
      CodespaceActOps.lock(
        context,
        [],
        now,
        LineageSql.selectCodespacesFrom(sql, id),
      );
      LineageSql.deleteBrowsersFrom(sql, id, entity.accountId);
      return endPage(context, id, now);
    },
  );
  finish(context, id, ended, now);
}

/** A page of the tokens and apps `id` led to. */
function endPage(
  { sql, entity }: Account.Context,
  id: string,
  now: number,
): { readonly tokens: readonly string[]; readonly more: boolean } {
  const tokens = LineageSql.revokeTokensFrom(
    sql,
    id,
    entity.accountId,
    now,
    LEAK_PAGE,
  );
  const apps = LineageSql.revokeGrantsFrom(sql, id, now, LEAK_PAGE);
  if (apps > 0) ConnectorSql.ensurePrune(sql);
  return { tokens, more: tokens.length === LEAK_PAGE || apps === LEAK_PAGE };
}

function finish(
  context: Account.Context,
  id: string,
  ended: { readonly tokens: readonly string[]; readonly more: boolean },
  now: number,
): void {
  if (ended.more) {
    const message: CredentialActor.LeakedEndMessage = {
      type: "credential/leaked-end",
      id,
    };
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_FOREGROUND,
    });
  }
  if (ended.tokens.length === 0) return;
  CredentialOps.endWithTokens(context, ended.tokens, now);
  CredentialOps.scheduleAfterChange(context);
}

/** The credential/leaked-end message: a page more of what a leaked credential led to. */
function leakedEndStep(
  context: Account.Context,
  { id }: CredentialActor.LeakedEndMessage,
  now: number,
): void {
  const ended = AuditActs.act(
    context,
    {
      actor: Audit.NOBODY,
      now,
      from: { act: null, why: "credential-leaked" },
    },
    () => endPage(context, id, now),
  );
  finish(context, id, ended, now);
}

/**
 * `id` of this account's leaked: remembered for good, and all that came from it ends. `whole`: it was all its person
 * is, so it could link an account to sign in with, and the browsers from before any kept its line end too.
 */
function followLeak(
  context: Account.Context,
  id: string,
  whole: boolean,
  now: number,
): void {
  const { sql, entity } = context;
  const news = LineageSql.insertLeaked(sql, id, now);
  endFrom(context, id, now);
  if (whole) LineageSql.deleteBrowsersBefore(sql, entity.accountId);
  // Once: two administrators who made each other links would tell each other for ever.
  if (news && LineageSql.pageLinksFrom(sql, id, "", 1).length > 0)
    queueLinks(context, id, "");
}

function queueLinks(context: Account.Context, id: string, after: string): void {
  const message: CredentialActor.LeakedLinksMessage = {
    type: "credential/leaked-links",
    id,
    after,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
  });
}

/**
 * The credential/leaked-links message: queue the word that `id` leaked to each account a sign-in link made from it was
 * for, a message each, so one that doesn't answer holds up nobody, and a page of them at a time.
 */
function leakedLinksStep(
  context: Account.Context,
  { id, after }: CredentialActor.LeakedLinksMessage,
): void {
  const page = LineageSql.pageLinksFrom(context.sql, id, after, LEAK_PAGE);
  for (const { accountId } of page) {
    const tell: CredentialActor.LeakedTellMessage = {
      type: "credential/leaked-tell",
      id,
      accountId,
    };
    QueueSql.enqueue(context.sql, tell, {
      priority: Queue.PRIORITY_FOREGROUND,
    });
  }
  const last = page.at(-1);
  if (page.length === LEAK_PAGE && last !== undefined)
    queueLinks(context, id, last.key);
}

/** After a try an account didn't answer, the next one comes this much later: 30 s. */
const TELL_RETRY_MS = 30_000;

/** How many tries an account that isn't found gets: an hour of them. */
const MISSING_TRIES = 120;

/**
 * The credential/leaked-tell message: one account told, and tried again until it answers (1 subrequest). A 404 too, since
 * an account still on the last release has no such route. After MISSING_TRIES of those it isn't there, and has nobody in
 * it. Tries are counted and not the time, since a release that doesn't know the message keeps it and makes none.
 */
async function leakedTellStep(
  context: Account.Context,
  message: CredentialActor.LeakedTellMessage,
): Promise<void> {
  const { id, accountId } = message;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "sign-in",
      aud: ["auth"],
      acting: { for: accountId },
      rid: crypto.randomUUID(),
    });
    await CredentialClient.tellLinkLeaked(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId },
      { id },
    );
  } catch (error) {
    const missing =
      (message.missing ?? 0) +
      (error instanceof HttpError && error.status === 404 ? 1 : 0);
    if (missing >= MISSING_TRIES) return;
    console.error(
      failureLine(`leaked-tell: a${String(accountId)} didn't answer`, error),
    );
    const again: CredentialActor.LeakedTellMessage = { ...message, missing };
    QueueSql.enqueue(context.sql, again, {
      priority: Queue.PRIORITY_FOREGROUND,
      scheduled: Date.now() + TELL_RETRY_MS,
      failing: true,
    });
  }
}

/** POST /leaked/link's body: 422 when malformed. */
function parseLinkLeaked(body: unknown): Credential.LinkLeaked {
  const id: unknown = AccountOps.isRecord(body) ? body["id"] : undefined;
  if (typeof id !== "string" || id === "" || id.length > 64)
    throw new HttpError({ status: 422, type: "invalid", message: "id" });
  return { id };
}

/**
 * `id` leaked at the account of an administrator who made this person a sign-in link with it: what came in by the
 * link ends as what this account's own leak led to does, and its person hears, once.
 */
function linkLeaked(
  context: Account.Context,
  { id }: Credential.LinkLeaked,
  now: number,
): void {
  followLeak(context, id, false, now);
  NoticeOps.record(
    context,
    "leaked-link:" + id,
    "Something an administrator made you a sign-in link with has leaked. Nothing of yours did. githost ended anything that came from signing in by that link: browsers, tokens, connected apps and codespaces. If it's your only way to sign in, ask an administrator for a new link.",
    METHODS_PAGE,
    now,
  );
}

/**
 * End each live credential of this account that `hashes` names, and tell its people; a computer's key
 * is told and left working. Whether an
 * agent's version went up, for the route to deliver.
 */
function revokeLeaked(
  context: Account.Context,
  body: Credential.LeakedBody,
  now: number,
): Credential.LeakedResult & { readonly grantChanged: boolean } {
  const { sql, entity } = context;
  const revoked: string[] = [];
  const computers: string[] = [];
  let unknown = 0;
  let grantChanged = false;
  // Read before any ends: one may end others that were found with it, whose people still hear of them.
  const found = [...new Set(body.hashes)].map((hash) => {
    const token = CredentialSql.selectByHash(sql, hash);
    return {
      hash,
      token: token?.accountId === entity.accountId ? token : undefined,
    };
  });
  for (const { hash, token } of found) {
    /** Whether it's all its person is: a full-access token, or a browser they're signed in on. */
    const whole =
      token !== undefined &&
      entity.type === "User" &&
      (token.kind === "s" || token.full);
    if (token !== undefined && Credential.isLive(token, now)) {
      if (token.kind === "p") {
        const still = CredentialSql.select(sql, token);
        if (still !== undefined && Credential.isLive(still, now))
          grantChanged =
            CredentialOps.revokeToken(
              context,
              token.tokenId,
              now,
              // githost ends it, not a person: as a token ended when its maker left.
              Audit.NOBODY,
              { act: null, why: "credential-leaked" },
            ) || grantChanged;
        followLeak(context, token.tokenId, whole, now);
        tell(
          context,
          token.tokenId,
          `Your token "${token.name}"`,
          body.where,
          now,
          whole,
        );
      } else {
        CredentialSql.deleteSession(sql, entity.accountId, hash);
        followLeak(context, token.tokenId, whole, now);
        tell(
          context,
          token.tokenId,
          "A web session of yours",
          body.where,
          now,
          whole,
        );
      }
      revoked.push(token.tokenId);
      continue;
    }
    if (CredentialSql.deleteSessionTokenByHash(sql, entity.accountId, hash)) {
      const id = "session-token:" + hash.slice(0, 12);
      tell(context, id, "A session token of yours", body.where, now);
      revoked.push(id);
      continue;
    }
    if (CodespaceSql.removeToken(sql, hash)) {
      const id = "codespace-token:" + hash.slice(0, 12);
      tell(context, id, "A codespace's credential", body.where, now);
      revoked.push(id);
      continue;
    }
    // One that ended already: nothing of its own to end, but what it added may still let someone in.
    if (token !== undefined) {
      followLeak(context, token.tokenId, whole, now);
      if (whole)
        NoticeOps.record(
          context,
          "leaked:" + token.tokenId,
          `${token.kind === "p" ? `Your token "${token.name}"` : "A web session of yours"} was found ${body.where}. It had ended already. ${CHECK_METHODS}`,
          METHODS_PAGE,
          now,
        );
    }
    const connection = endConnection(context, hash, now);
    if (connection !== undefined) {
      followLeak(context, connection.id, entity.type === "User", now);
      const id = "connector:" + connection.id;
      tell(
        context,
        id,
        `Your connection "${connection.clientName}"`,
        body.where,
        now,
        entity.type === "User",
      );
      revoked.push(id);
      continue;
    }
    const computer = RunnerSql.selectByHash(sql, hash);
    if (computer !== undefined && computer.revokedAt === null) {
      tellOfComputer(context, computer, body, now);
      computers.push(computer.id);
      continue;
    }
    unknown += 1;
  }
  // Each line names what ended and where, never a credential's text or hash.
  if (revoked.length > 0 || computers.length > 0)
    console.log(
      JSON.stringify({
        event: "credential-leaked",
        accountId: entity.accountId,
        revoked,
        computers,
        where: body.where,
      }),
    );
  return { revoked, unknown, computers, grantChanged };
}

/**
 * The connection a live connector access or refresh token with this hash belongs to, ended with every
 * token it issued and what was made through it; undefined when the hash names no live one, or its connection no longer stands.
 */
function endConnection(
  context: Account.Context,
  hash: string,
  now: number,
): ConnectorSql.GrantRow | undefined {
  const { sql } = context;
  const token =
    ConnectorSql.selectToken(sql, hash, "access") ??
    ConnectorSql.selectToken(sql, hash, "refresh");
  if (
    token === undefined ||
    token.revokedAt !== null ||
    (token.expiresAt !== null && now >= token.expiresAt)
  )
    return undefined;
  const grant = ConnectorSql.selectGrant(sql, token.grantId);
  if (grant === undefined || !ConnectorOps.stands(grant, now)) return undefined;
  const ended = ConnectorOps.endFollowing(
    context,
    grant.id,
    "credential-leaked",
    now,
  );
  return ended ? grant : undefined;
}

/**
 * A computer's key was found: kept for its page, and its owner hears it. Once where it was only seen,
 * and once more when it may still be there to read; never the milder after that, nor the same again.
 */
function tellOfComputer(
  context: Account.Context,
  computer: Runner.Val,
  { where, kept }: Credential.LeakedBody,
  now: number,
): void {
  const found: Runner.KeyFound = { at: now, where, kept };
  if (!RunnerSql.setKeyFound(context.sql, computer, found)) return;
  NoticeOps.record(
    context,
    "leaked:runner:" + computer.id + (kept ? ":kept" : ":seen"),
    `The key for ${computer.name} was ${where}, and it still works. ${kept ? "It may still be there. " : ""}End it from the computer's page.`,
    computerPage(context.entity, computer.id),
    now,
  );
}

/** A computer's page in its owner's settings: a person's, or an organization's. */
function computerPage(owner: Account.Val, id: string): string {
  return (
    (owner.type === "Organization"
      ? "/orgs/" + encodeURIComponent(owner.login)
      : "") +
    "/settings/runners/" +
    encodeURIComponent(id)
  );
}

/**
 * Its people hear it (an agent's person too, NoticeOps.record), once per credential. `linked`: it could add a way
 * to sign in as its person, so they're sent to where those are, each it added marked.
 */
function tell(
  context: Account.Context,
  id: string,
  what: string,
  where: string,
  now: number,
  linked = false,
): void {
  NoticeOps.record(
    context,
    "leaked:" + id,
    `${what} was found ${where}, so githost ended it. ${linked ? CHECK_METHODS : "Make a new one if you still need it."}`,
    linked ? METHODS_PAGE : "/settings/tokens",
    now,
  );
}

export {
  MAX_LEAKED_HASHES,
  leakedEndStep,
  leakedLinksStep,
  leakedTellStep,
  linkLeaked,
  MISSING_TRIES,
  parseLinkLeaked,
  parseAsked,
  parseLeakedBody,
  revokeLeaked,
};
