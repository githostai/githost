// Credentials found where they leaked (program projects/platform/issues/secret-scanning.md): in a
// transcript, or in a write a repository would publish. At the account they belong to, by their
// hashes (SHA-256 hex of the text, as the Token table keeps them): each live one ends at once, and
// its holder hears where it was found, by its name and id, never its text. A hash that names no live
// credential here is counted and nothing more, so a string that only looks like a token tells no
// one anything.
//
// Which ones end here: personal tokens (ghp_), web sessions (gho_), agents' session tokens, and
// connector access and refresh tokens (ghu_, ghr_), whose whole connection ends with every token it
// issued, as giving one back does. Runner and installation tokens aren't kept in these tables and
// aren't ended yet: they count as unknown (the design's "missing").
//
// A site administrator ends an account's live credentials of one kind made before a time, once
// (POST /credentials/end-before, through api's POST /api/admin/accounts/:login/credentials/end-before
// and scripts/end-credentials-before.ts). Each one's holder hears it by githost's notice, in the words
// a credential found where it shouldn't be gets (tell): what it was, `where`, and that
// githost ended it.
//
// The kinds, as a token's letter names them:
// - `p`: personal tokens, revoked by githost (Audit.NOBODY), as revokeLeaked does; an agent's narrowed
//   grant is delivered by the route;
// - `o`: web sessions;
// - `a`: an agent's session tokens;
// - `u`, `r`: connector access and refresh tokens: the connections (grants) issued before the time end,
//   with every token they issued (ConnectorSql.revokeGrant, as connector-ops' revoke does).
//
// Bounded: at most END_PAGE end a call; past it the answer says `more`, and the caller asks again.
// Nothing is logged of a credential but its id.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as ConnectorOps from "../connector/connector-ops.ts";
import * as ConnectorSql from "../connector/connector-sql.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as Credential from "./credential.ts";
import * as CredentialOps from "./credential-ops.ts";
import * as CredentialSql from "./credential-sql.ts";

/** Most hashes one call ends: a write's or an append's MAX_LEAKS. */
const MAX_LEAKED_HASHES = 32;

/** Longest `where` a caller may give: a repository, a commit and a path, or a session. */
const MAX_WHERE = 400;

function parseLeakedBody(body: unknown): Credential.LeakedBody {
  const hashes: unknown = AccountOps.isRecord(body)
    ? body["hashes"]
    : undefined;
  const where: unknown = AccountOps.isRecord(body) ? body["where"] : undefined;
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
  return {
    hashes: hashes.filter((h): h is string => typeof h === "string"),
    where,
  };
}

/**
 * End each live credential of this account that `hashes` names, and tell its people. Whether an
 * agent's grant version went up, for the route to deliver.
 */
function revokeLeaked(
  context: Account.Context,
  body: Credential.LeakedBody,
  now: number,
): Credential.LeakedResult & { readonly grantChanged: boolean } {
  const { sql, entity } = context;
  const revoked: string[] = [];
  let unknown = 0;
  let grantChanged = false;
  for (const hash of new Set(body.hashes)) {
    const token = CredentialSql.selectByHash(sql, hash);
    if (
      token !== undefined &&
      token.accountId === entity.accountId &&
      Credential.isLive(token, now)
    ) {
      if (token.kind === "p") {
        grantChanged =
          CredentialOps.revokeToken(
            context,
            token.tokenId,
            now,
            // githost ends it, not a person: as a token ended when its maker left.
            Audit.NOBODY,
          ) || grantChanged;
        tell(
          context,
          token.tokenId,
          `Your token "${token.name}"`,
          body.where,
          now,
        );
      } else {
        CredentialSql.deleteSession(sql, entity.accountId, hash);
        tell(context, token.tokenId, "A web session of yours", body.where, now);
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
    const connection = endConnection(sql, hash, now);
    if (connection !== undefined) {
      const id = "connector:" + connection.id;
      tell(
        context,
        id,
        `Your connection "${connection.clientName}"`,
        body.where,
        now,
      );
      revoked.push(id);
      continue;
    }
    unknown += 1;
  }
  // Each line names what ended and where, never a credential's text or hash.
  if (revoked.length > 0)
    console.log(
      JSON.stringify({
        event: "credential-leaked",
        accountId: entity.accountId,
        revoked,
        where: body.where,
      }),
    );
  return { revoked, unknown, grantChanged };
}

/**
 * The connection a live connector access or refresh token with this hash belongs to, ended with every
 * token it issued; undefined when the hash names no live one, or its connection no longer stands.
 */
function endConnection(
  sql: SqlStorage,
  hash: string,
  now: number,
): ConnectorSql.GrantRow | undefined {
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
  return ConnectorSql.revokeGrant(sql, grant.id, now) ? grant : undefined;
}

/** Its people hear it (an agent's person too, NoticeOps.record), once per credential. */
function tell(
  context: Account.Context,
  id: string,
  what: string,
  where: string,
  now: number,
): void {
  NoticeOps.record(
    context,
    "leaked:" + id,
    `${what} was found ${where}, so githost ended it. Make a new one if you still need it.`,
    "/settings/tokens",
    now,
  );
}

/** Most credentials one call ends. */
const END_PAGE = 200;

/** The kind letters this ends. */
const END_KINDS: ReadonlySet<string> = new Set(["p", "o", "a", "u", "r"]);

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

/** `{kind, before, where}`: 422 for another kind letter, a time that isn't ms, or a `where` past MAX_WHERE. */
function parseEndBeforeBody(body: unknown): Credential.EndBeforeBody {
  if (!AccountOps.isRecord(body))
    return invalid("The body is {kind, before, where}");
  const { kind, before, where } = body;
  if (typeof kind !== "string" || !END_KINDS.has(kind))
    return invalid("kind is one of p, o, a, u, r");
  if (typeof before !== "number" || !Number.isSafeInteger(before) || before < 0)
    return invalid("before is milliseconds since 1970");
  if (
    typeof where !== "string" ||
    where.length === 0 ||
    where.length > MAX_WHERE
  )
    return invalid("where");
  return { kind, before, where };
}

/**
 * End this account's live credentials of `body.kind` made before `body.before`, at most END_PAGE, each
 * with its notice. Whether an agent's grant version went up, for the route to deliver.
 */
function endBefore(
  context: Account.Context,
  body: Credential.EndBeforeBody,
  now: number,
): Credential.EndedBefore & { readonly grantChanged: boolean } {
  const { sql, entity } = context;
  const accountId = entity.accountId;
  const ended: string[] = [];
  let more = false;
  let grantChanged = false;
  switch (body.kind) {
    case "p":
    case "o": {
      const live = CredentialSql.selectLiveBefore(
        sql,
        accountId,
        body.kind === "p" ? "p" : "s",
        body.before,
        now,
        END_PAGE + 1,
      );
      more = live.length > END_PAGE;
      for (const token of live.slice(0, END_PAGE)) {
        if (token.kind === "p") {
          grantChanged =
            CredentialOps.revokeToken(
              context,
              token.tokenId,
              now,
              Audit.NOBODY,
            ) || grantChanged;
          tell(
            context,
            token.tokenId,
            `Your token "${token.name}"`,
            body.where,
            now,
          );
        } else {
          CredentialSql.deleteSession(sql, accountId, token.hash);
          tell(
            context,
            token.tokenId,
            "A web session of yours",
            body.where,
            now,
          );
        }
        ended.push(token.tokenId);
      }
      break;
    }
    case "a": {
      const hashes = CredentialSql.selectSessionTokensBefore(
        sql,
        accountId,
        body.before,
        now,
        END_PAGE + 1,
      );
      more = hashes.length > END_PAGE;
      for (const hash of hashes.slice(0, END_PAGE)) {
        if (!CredentialSql.deleteSessionTokenByHash(sql, accountId, hash))
          continue;
        const id = "session-token:" + hash.slice(0, 12);
        tell(context, id, "A session token of yours", body.where, now);
        ended.push(id);
      }
      break;
    }
    case "u":
    case "r": {
      const grants = ConnectorSql.selectStandingBefore(
        sql,
        now,
        now - ConnectorOps.IDLE_MS,
        body.before,
        END_PAGE + 1,
      );
      more = grants.length > END_PAGE;
      for (const grant of grants.slice(0, END_PAGE)) {
        if (!ConnectorSql.revokeGrant(sql, grant.id, now)) continue;
        const id = "connector:" + grant.id;
        tell(
          context,
          id,
          `Your connection "${grant.clientName}"`,
          body.where,
          now,
        );
        ended.push(id);
      }
      break;
    }
  }
  // Each line names what ended, never a credential's text or hash.
  if (ended.length > 0)
    console.log(
      JSON.stringify({
        event: "credential-ended-before",
        accountId,
        kind: body.kind,
        ended,
        more,
      }),
    );
  return more
    ? { ended: ended.length, more: true, grantChanged }
    : { ended: ended.length, grantChanged };
}

export {
  END_PAGE,
  MAX_LEAKED_HASHES,
  endBefore,
  parseEndBeforeBody,
  parseLeakedBody,
  revokeLeaked,
};
