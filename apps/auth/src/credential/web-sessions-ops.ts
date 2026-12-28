// The browsers signed in as a person (githost#762): what each keeps of its sign-in, their list, and
// ending one. A browser here is a web session, a Token row of kind 's': one they signed in to, or one
// their full-access token opened. An agent's own browser is its session's (BrowserSession), never here.
//
// Its person sees the whole list and may end any of it, signed in or on a full-access token, which is
// them. Nobody else does: where somebody signs in from is theirs, so an administrator, who can end
// everything of theirs at once, isn't shown it.
//
// What a sign-in leaves is written with its row and goes with it. Its last use is written once an hour
// anyway (CredentialOps.verify), so showing the list costs no page a write.
import { HttpError } from "@githost/lib/http-error";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import type * as Service from "../service/service.ts";
import type * as Credential from "./credential.ts";
import * as CredentialSql from "./credential-sql.ts";

/** Most of the browsers a person signed in to that the list shows: the newest. */
const MAX_SIGNED_IN = 100;
/** Tokens with browsers open, or one token's browsers, a page. */
const OPENED_PAGE = 10;
/** Most of a token's browsers counted: past it, "200+". */
const MOST_COUNTED = 200;
/** Longest user-agent and place kept. */
const MAX_AGENT = 256;
const MAX_NEAR = 100;
/** Most other ways to sign in a person has (signin-d1.ts MAX_IDENTITIES). */
const MAX_OTHERS = 10;
/** An identity's digest (signin-changes.ts identityId): SHA-256, base64url. */
const IDENTITY = /^[\w-]{43}$/;
/** A page's key: the last row's time and id. */
const KEY = /^(\d{1,15})\.([0-9a-f-]{36})$/;

const TOKEN_ID = /^[0-9a-f-]{36}$/;

const badCursor = (): HttpError =>
  new HttpError({
    status: 400,
    type: "bad_cursor",
    message: "after: a page's `next`",
  });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const textOf = (value: unknown, most: number): string | null =>
  typeof value === "string" && value !== "" ? value.slice(0, most) : null;

const providerOf = (value: unknown): Service.Provider | null =>
  value === "github" || value === "google" || value === "oidc" ? value : null;

/** A sign-in body's `from`. One that says nothing of its browser still signs in: the list says less. */
function parseFrom(body: unknown): Credential.SignInFrom {
  const from = AccountOps.isRecord(body) ? body["from"] : undefined;
  if (!AccountOps.isRecord(from)) return { agent: null, near: null };
  return {
    agent: textOf(from["agent"], MAX_AGENT),
    near: textOf(from["near"], MAX_NEAR),
  };
}

/** POST /sessions/oidc's body: the browser, and the method where it's said. */
function parseSignedInAs(body: unknown): Credential.SignedInAs {
  const from = parseFrom(body);
  const method = AccountOps.isRecord(body) ? body["method"] : undefined;
  if (!AccountOps.isRecord(method)) return { from, method: null };
  const provider = providerOf(method["provider"]);
  const identity = method["identity"];
  if (
    provider === null ||
    typeof identity !== "string" ||
    !IDENTITY.test(identity)
  )
    throw invalid("method: a provider, and the identity's digest");
  return {
    from,
    method: {
      provider,
      identity,
      link: method["link"] === true,
      line: lineOf(method["line"]),
      // A sign-in from before this said it says nothing.
      elsewhere: lineOf(method["elsewhere"] ?? []),
    },
  };
}

/** What a way to sign in was added from, by id. 422 when it isn't ids. */
function lineOf(value: unknown): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length > CredentialSql.LINE_MAX ||
    !value.every((id) => typeof id === "string" && id.length <= 64)
  )
    throw invalid("line: ids");
  return value.map(String);
}

/** The same body, as what's asked before the sign-in; null where it names no method. */
function parseMethodAsked(
  body: unknown,
  { method }: Credential.SignedInAs,
): Credential.MethodAsked | null {
  if (method === null || !AccountOps.isRecord(body)) return null;
  const others = body["others"];
  if (!Array.isArray(others) || others.length > MAX_OTHERS)
    throw invalid("others: the lines of the other ways to sign in");
  return {
    method,
    leaked: body["leaked"] === true,
    others: others.map((line: unknown) => lineOf(line)),
  };
}

/** A row as its person sees it; `asking`, the hash of the browser that asks. */
const viewOf = (
  row: CredentialSql.WebSessionRow,
  asking: string | null,
): Credential.WebSession => ({
  id: row.tokenId,
  current: row.hash === asking,
  agent: row.signInAgent,
  near: row.signInPlace,
  signedInAt: row.createdAt,
  lastUsedAt: row.lastUsedAt ?? row.createdAt,
  expiresAt: row.expiresAt,
  provider: providerOf(row.signInProvider),
  link: row.signInLink === 1,
  openedBy:
    row.openedBy === null
      ? null
      : { id: row.openedBy, name: row.openerName ?? "" },
});

function keyOf(after: string | null): CredentialSql.WebSessionKey | null {
  if (after === null) return null;
  const [, at, tokenId] = KEY.exec(after) ?? [];
  if (at === undefined || tokenId === undefined) throw badCursor();
  return { createdAt: Number(at), tokenId };
}

/** A page of one token's browsers, newest first. */
function openedBy(
  context: Account.Context,
  asking: string | null,
  tokenId: string,
  after: string | null,
  now: number,
): Credential.WebSessionList["opened"] {
  const { sql, entity } = context;
  const ref = { accountId: entity.accountId, tokenId };
  const rows = CredentialSql.pageOpenedBy(
    sql,
    ref,
    keyOf(after),
    now,
    OPENED_PAGE + 1,
  );
  const shown = rows.slice(0, OPENED_PAGE);
  const last = shown.at(-1);
  return {
    by: { id: tokenId, name: CredentialSql.selectTokenName(sql, ref) },
    browsers: shown.map((row) => viewOf(row, asking)),
    next:
      rows.length > OPENED_PAGE && last !== undefined
        ? String(last.createdAt) + "." + last.tokenId
        : null,
  };
}

/** A page of the tokens with browsers open, each with how many. */
function openers(
  context: Account.Context,
  asking: string | null,
  after: string | null,
  now: number,
): Credential.WebSessionList["opened"] {
  const { sql, entity } = context;
  const { accountId } = entity;
  if (after !== null && !TOKEN_ID.test(after)) throw badCursor();
  const tokens: Credential.Opener[] = [];
  let id = CredentialSql.nextOpener(sql, accountId, after ?? "", now);
  while (id !== undefined && tokens.length < OPENED_PAGE) {
    const ref = { accountId, tokenId: id };
    const { n, lastUsedAt, current } = CredentialSql.countOpenedBy(
      sql,
      ref,
      asking,
      now,
      MOST_COUNTED + 1,
    );
    tokens.push({
      id,
      name: CredentialSql.selectTokenName(sql, ref),
      browsers: Math.min(n, MOST_COUNTED),
      more: n > MOST_COUNTED,
      lastUsedAt,
      current: current === 1,
    });
    id = CredentialSql.nextOpener(sql, accountId, id, now);
  }
  return {
    by: null,
    tokens,
    next: id === undefined ? null : (tokens.at(-1)?.id ?? null),
  };
}

/**
 * The browsers signed in as this person: those they signed in to, and those their tokens opened, which
 * can be many and all alike, so by token: the tokens, or `by` one, its own.
 */
function list(
  context: Account.Context,
  asking: string | null,
  by: string | null,
  after: string | null,
  now: number,
): Credential.WebSessionList {
  const { sql, entity } = context;
  return {
    signedIn: CredentialSql.selectSignedIn(
      sql,
      entity.accountId,
      now,
      MAX_SIGNED_IN,
    ).map((row) => viewOf(row, asking)),
    opened:
      by === null
        ? openers(context, asking, after, now)
        : openedBy(context, asking, by, after, now),
  };
}

/**
 * Sign one browser out: its row goes, so its next request is refused, and a page's seal already
 * signed ends within the minute. The entry names the session by its id, as its sign-in's does, and
 * never says the browser or the place, which the log would keep long after the session.
 */
function end(access: Account.ContextAccess, id: string, now: number): void {
  const { context } = access;
  const { sql, entity } = context;
  const session = CredentialSql.select(sql, {
    accountId: entity.accountId,
    tokenId: id,
  });
  if (session === undefined || session.kind !== "s")
    throw new HttpError({
      status: 404,
      type: "not-signed-in",
      message: "That browser isn't signed in",
    });
  AuditActs.byCaller(access, now, () => {
    CredentialSql.deleteSessionById(sql, session);
    AuditSql.entry(sql, {
      what: "sign-in",
      who: null,
      on: { kind: "account", id: entity.accountId },
      before: {
        session: id,
        ...(session.openedBy === null ? {} : { token: session.openedBy }),
      },
      after: null,
    });
  });
}

export { parseMethodAsked, parseFrom, parseSignedInAs, list, end };
