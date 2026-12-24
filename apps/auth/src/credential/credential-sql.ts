// The credential aspect's DO SQL: the Token table (personal access tokens and web sessions). Every
// statement is indexed (the primary key, the hash, TokenEnd, TokenEnded or TokenSession), so one
// that finds web sessions reads those, not the personal tokens kept beside them.

import type { SqlStorage } from "@cloudflare/workers-types";
import migration0010 from "../../migrations/credential/0010-tables.sql";
import migration0011 from "../../migrations/credential/0011-origin.sql";
import migration0012 from "../../migrations/credential/0012-session-index.sql";
import migration0013 from "../../migrations/credential/0013-token-changed.sql";
import migration0014 from "../../migrations/credential/0014-token-replaced.sql";
import migration0015 from "../../migrations/credential/0015-ending-givers.sql";
import migration0016 from "../../migrations/credential/0016-made-with-token.sql";
import migration0017 from "../../migrations/credential/0017-web-session.sql";
import migration0018 from "../../migrations/credential/0018-token-browsers.sql";
import migration0019 from "../../migrations/credential/0019-used.sql";
import migration0020 from "../../migrations/credential/0020-token-named.sql";
import { newTokenAppId } from "@githost/lib/claims";
import type { Migration } from "@githost/lib/migrate";
import * as Caps from "../caps/caps.ts";
import * as Credential from "./credential.ts";

/**
 * The credential aspect's migrations, spread into the Domain's list. Append only. One that rebuilds Token
 * must make other aspects' triggers on it again, since SQLite drops them with the table: connector/0006's
 * connector_line_kept and codespace's codespace_line_kept (its made-with migration). A new account runs
 * theirs after these, so a test on a new object passes without them.
 */
const credentialMigrations: readonly Migration[] = [
  { aspect: "credential", version: 10, name: "tables", sql: migration0010 },
  { aspect: "credential", version: 11, name: "origin", sql: migration0011 },
  {
    aspect: "credential",
    version: 12,
    name: "session-index",
    sql: migration0012,
  },
  {
    aspect: "credential",
    version: 13,
    name: "token-changed",
    sql: migration0013,
  },
  {
    aspect: "credential",
    version: 14,
    name: "token-replaced",
    sql: migration0014,
  },
  {
    aspect: "credential",
    version: 15,
    name: "ending-givers",
    sql: migration0015,
  },
  {
    aspect: "credential",
    version: 16,
    name: "made-with-token",
    sql: migration0016,
  },
  {
    aspect: "credential",
    version: 17,
    name: "web-session",
    sql: migration0017,
  },
  {
    aspect: "credential",
    version: 18,
    name: "token-browsers",
    sql: migration0018,
  },
  { aspect: "credential", version: 19, name: "used", sql: migration0019 },
  {
    aspect: "credential",
    version: 20,
    name: "token-named",
    sql: migration0020,
  },
];

const TOKEN_COLUMNS =
  "accountId, tokenId, kind, name, hash, full, permissions, repositories, refs, paths, " +
  "expiresAt, lastUsedAt, revokedAt, createdAt, openedBy, agentsOrg, madeBy, madeWith, ownHands, appId, originBy, originAt, madeWithId";

/** When a token ended: the earlier of its revocation and its expiry (TokenEnded's expression). */
const ENDED =
  "min(coalesce(revokedAt, expiresAt), coalesce(expiresAt, revokedAt))";

/**
 * Most personal access tokens any account can hold live, at the highest an administrator raises its
 * cap to (its own is CapsOps.capOf "tokens"); the list shows this many and says if ended ones were cut.
 */
const MAX_LIVE_TOKENS = Caps.CEILINGS.tokens;
/** Ended personal tokens are kept this long (docs/RETENTION.md). */
const ENDED_TOKEN_KEEP_MS = 90 * 86_400_000;
/** Most ended tokens one retention page deletes. */
const RETENTION_PAGE = 2_000;

/** A token by its hash, live or not; undefined when no Token row has it. */
function selectTokenByHash(
  sql: SqlStorage,
  hash: string,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "SELECT " + TOKEN_COLUMNS + " FROM Token WHERE hash = ?",
      hash,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

/** A personal token by its app id (TokenApp), live or not; undefined when none has it. */
function selectTokenByAppId(
  sql: SqlStorage,
  appId: number,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "SELECT " + TOKEN_COLUMNS + " FROM Token WHERE appId = ? AND kind = 'p'",
      appId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

function selectToken(
  sql: SqlStorage,
  ref: Credential.Ref,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "SELECT " +
        TOKEN_COLUMNS +
        " FROM Token WHERE accountId = ? AND tokenId = ?",
      ref.accountId,
      ref.tokenId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

/** A new token. */
function insertToken(
  sql: SqlStorage,
  params: Credential.Def & Partial<Credential.Val>,
): Credential.Val {
  const row = sql
    .exec<Credential.Row>(
      "INSERT INTO Token (" +
        TOKEN_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        TOKEN_COLUMNS,
      params.accountId,
      params.tokenId,
      params.kind,
      params.name,
      params.hash,
      params.full ? 1 : 0,
      JSON.stringify(params.permissions),
      JSON.stringify(params.repositories),
      params.refs === null ? null : JSON.stringify(params.refs),
      params.paths === null ? null : JSON.stringify(params.paths),
      params.expiresAt,
      params.lastUsedAt ?? null,
      params.revokedAt ?? null,
      params.createdAt ?? Date.now(),
      params.openedBy,
      params.agentsOrg,
      params.madeBy,
      params.madeWith,
      params.ownHands ? 1 : 0,
      params.appId === undefined && params.kind === "p"
        ? newTokenAppId()
        : (params.appId ?? null),
      params.originBy ?? null,
      params.originAt ?? null,
      params.madeWithId ?? null,
    )
    .one();
  return Credential.fromRow(row);
}

/** What a new web session keeps of its sign-in, on its row. */
function noteSignIn(
  sql: SqlStorage,
  ref: Credential.Ref,
  { from, method }: Credential.SignedInAs,
): void {
  sql.exec(
    "UPDATE Token SET signInAgent = ?, signInPlace = ?, signInProvider = ?, signInIdentity = ?, signInLink = ? " +
      "WHERE accountId = ? AND tokenId = ?",
    from.agent,
    from.near,
    method?.provider ?? null,
    method?.identity ?? null,
    method?.link === true ? 1 : 0,
    ref.accountId,
    ref.tokenId,
  );
}

/** Record a use of the web session `ref` at `now`, and move its end to `expiresAt`. */
function slideSession(
  sql: SqlStorage,
  ref: Credential.Ref,
  now: number,
  expiresAt: number,
): void {
  sql.exec(
    "UPDATE Token SET lastUsedAt = ?, expiresAt = ? WHERE accountId = ? AND tokenId = ? AND kind = 's'",
    now,
    expiresAt,
    ref.accountId,
    ref.tokenId,
  );
}

/** Record a use of `ref` at `now`. */
function touchToken(
  sql: SqlStorage,
  ref: Credential.Ref,
  now: number,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "UPDATE Token SET lastUsedAt = ? WHERE accountId = ? AND tokenId = ? RETURNING " +
        TOKEN_COLUMNS,
      now,
      ref.accountId,
      ref.tokenId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

/** The agent's own credential was used at `now`: the first time stays, whatever becomes of the token. */
function markUsed(sql: SqlStorage, accountId: number, now: number): void {
  sql.exec(
    "INSERT INTO CredentialUsed (accountId, at) VALUES (?, ?) ON CONFLICT (accountId) DO NOTHING",
    accountId,
    now,
  );
}

/** Whether the agent has ever used a credential of its own, one since ended or deleted included. */
function everUsed(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec(
        // A token's own use too: one first used while a rollback ran code that marks nothing has only that.
        "SELECT 1 FROM CredentialUsed WHERE accountId = ?1 UNION ALL " +
          "SELECT 1 FROM Token WHERE accountId = ?1 AND kind = 'p' AND lastUsedAt IS NOT NULL LIMIT 1",
        accountId,
      )
      .toArray().length > 0
  );
}

/** Whether one of the account's own tokens was used after `at`: not a session's. A row for each token. */
function usedSince(sql: SqlStorage, accountId: number, at: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM Token WHERE accountId = ? AND kind = 'p' AND lastUsedAt > ? LIMIT 1",
        accountId,
        at,
      )
      .toArray().length > 0
  );
}

/** The account's live personal tokens at `now`. */
function countLiveTokens(
  sql: SqlStorage,
  accountId: number,
  now: number,
): number {
  // TokenEnd holds the unrevoked ones, so the ended ones kept aren't read: one seek for those that
  // never end, one for those yet to.
  return sql
    .exec<{ n: number }>(
      "SELECT (SELECT count(*) FROM Token INDEXED BY TokenEnd WHERE accountId = ?1 AND kind = 'p' AND revokedAt IS NULL AND expiresAt IS NULL) + " +
        "(SELECT count(*) FROM Token INDEXED BY TokenEnd WHERE accountId = ?1 AND kind = 'p' AND revokedAt IS NULL AND expiresAt > ?2) AS n",
      accountId,
      now,
    )
    .one().n;
}

/** A page of the account's personal tokens. */
interface TokenPage {
  readonly tokens: readonly Credential.Val[];
  /** Ended tokens past the page were cut. */
  readonly more: boolean;
}

/**
 * Personal tokens: the live ones, newest first, then the ended ones kept, most recently ended first,
 * at most MAX_LIVE_TOKENS in all. The live ones are read by TokenEnd (those that never end, and those
 * yet to), which holds at most the cap; the ended ones by TokenEnded, from `now` back, a page only. Both
 * read at the one `now`, in one synchronous call, so a token is in one half or the other, never both.
 * Those that ended together (all of an account's at once) are newest first among themselves, which
 * sorts no more than the tokens cap. A value a renewal replaced isn't listed, nor read
 * (TokenShownEnded holds none): the token goes on as its newer row, which keeps its app id, and so
 * the acts recorded under it.
 */
function listTokens(
  sql: SqlStorage,
  accountId: number,
  now: number,
): TokenPage {
  const live = sql
    .exec<Credential.Row>(
      "SELECT * FROM (SELECT " +
        TOKEN_COLUMNS +
        " FROM Token INDEXED BY TokenEnd WHERE accountId = ?1 AND kind = 'p' AND revokedAt IS NULL AND expiresAt IS NULL " +
        "UNION ALL SELECT " +
        TOKEN_COLUMNS +
        " FROM Token INDEXED BY TokenEnd WHERE accountId = ?1 AND kind = 'p' AND revokedAt IS NULL AND expiresAt > ?2) " +
        "ORDER BY createdAt DESC, tokenId DESC LIMIT ?3",
      accountId,
      now,
      MAX_LIVE_TOKENS + 1,
    )
    .toArray();
  const ended = sql
    .exec<Credential.Row>(
      "SELECT " +
        TOKEN_COLUMNS +
        " FROM Token INDEXED BY TokenShownEnded WHERE kind = 'p' AND replacedAt IS NULL AND accountId = ? AND " +
        ENDED +
        " <= ? ORDER BY " +
        ENDED +
        " DESC, createdAt DESC, tokenId DESC LIMIT ?",
      accountId,
      now,
      Math.max(0, MAX_LIVE_TOKENS + 1 - live.length),
    )
    .toArray();
  const rows = [...live, ...ended];
  return {
    tokens: rows.slice(0, MAX_LIVE_TOKENS).map(Credential.fromRow),
    more: rows.length > MAX_LIVE_TOKENS,
  };
}

/** Mark the revoked token `ref` as a value a renewal replaced: the list leaves it out (TokenShownEnded). */
function markReplaced(sql: SqlStorage, ref: Credential.Ref): void {
  sql.exec(
    "UPDATE Token SET replacedAt = revokedAt WHERE accountId = ? AND tokenId = ? AND kind = 'p' AND revokedAt IS NOT NULL",
    ref.accountId,
    ref.tokenId,
  );
}

/** Revoke one live personal token; undefined when there's no such live token. */
function revokeToken(
  sql: SqlStorage,
  ref: Credential.Ref,
  now: number,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "UPDATE Token SET revokedAt = ? WHERE accountId = ? AND tokenId = ? AND kind = 'p' AND revokedAt IS NULL RETURNING " +
        TOKEN_COLUMNS,
      now,
      ref.accountId,
      ref.tokenId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

/**
 * A live personal token's name, limits and end as `next` has them: undefined when it isn't live (or
 * isn't a personal token). audit_token_changed keeps it as it was beside it.
 */
function changeToken(
  sql: SqlStorage,
  ref: Credential.Ref,
  next: Credential.Changed,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "UPDATE Token SET name = ?, permissions = ?, repositories = ?, refs = ?, paths = ?, expiresAt = ? " +
        "WHERE accountId = ? AND tokenId = ? AND kind = 'p' AND revokedAt IS NULL RETURNING " +
        TOKEN_COLUMNS,
      next.name,
      JSON.stringify(next.permissions),
      JSON.stringify(next.repositories),
      next.refs === null ? null : JSON.stringify(next.refs),
      next.paths === null ? null : JSON.stringify(next.paths),
      next.expiresAt,
      ref.accountId,
      ref.tokenId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

/**
 * Revoke the live personal tokens `madeBy` made for the account by `until`, and those that came from
 * one they made by then, whoever made these: at most `limit` of them (null: all). Their ids. Each half
 * reads its own index (TokenMadeBy, TokenOriginBy) and stops at `limit`: the two in one condition would
 * read every token the account ever had.
 */
function revokeTokensMadeBy(
  sql: SqlStorage,
  accountId: number,
  madeBy: number,
  until: number,
  now: number,
  limit: number | null,
): readonly string[] {
  return sql
    .exec<{ tokenId: string }>(
      "UPDATE Token SET revokedAt = ?1 WHERE accountId = ?2 AND tokenId IN (" +
        "SELECT tokenId FROM (SELECT tokenId FROM Token INDEXED BY TokenMadeBy WHERE accountId = ?2 AND madeBy = ?3 AND createdAt <= ?4 AND kind = 'p' AND revokedAt IS NULL LIMIT ?5) " +
        "UNION SELECT tokenId FROM (SELECT tokenId FROM Token INDEXED BY TokenOriginBy WHERE accountId = ?2 AND originBy = ?3 AND originAt <= ?4 AND kind = 'p' AND revokedAt IS NULL LIMIT ?5) " +
        "LIMIT ?5) RETURNING tokenId",
      now,
      accountId,
      madeBy,
      until,
      limit ?? -1,
    )
    .toArray()
    .map((r) => r.tokenId);
}

/**
 * Revoke the account's live personal tokens but those `madeBy` made, one nobody is named for included; answered newest
 * first. Read by TokenEnd, which holds the live ones alone, and not by TokenMadeBy, which leaves out those with nobody named.
 */
function revokeTokensNotMadeBy(
  sql: SqlStorage,
  accountId: number,
  madeBy: number,
  now: number,
): readonly Credential.Val[] {
  return sql
    .exec<Credential.Row>(
      "UPDATE Token SET revokedAt = ?1 WHERE accountId = ?2 AND tokenId IN (" +
        "SELECT tokenId FROM Token INDEXED BY TokenEnd WHERE accountId = ?2 AND kind = 'p' AND revokedAt IS NULL AND expiresAt IS NULL AND madeBy IS NOT ?3 " +
        "UNION ALL SELECT tokenId FROM Token INDEXED BY TokenEnd WHERE accountId = ?2 AND kind = 'p' AND revokedAt IS NULL AND expiresAt > ?1 AND madeBy IS NOT ?3" +
        ") RETURNING " +
        TOKEN_COLUMNS,
      now,
      accountId,
      madeBy,
    )
    .toArray()
    .map(Credential.fromRow)
    .toSorted((a, b) => b.createdAt - a.createdAt);
}

/**
 * `below`: the token or connection ?2 of the account ?1, revoked at ?3, and every token and connection that came
 * from it, by id. How it walks is revokeTokensMadeWith's note; a connection is walked as a token is.
 */
const MADE_WITH_BELOW =
  "WITH RECURSIVE below(id) AS (SELECT ?2 UNION " +
  "SELECT t.tokenId FROM below CROSS JOIN Token t INDEXED BY TokenMadeWithId ON t.accountId = ?1 AND t.madeWithId = below.id " +
  "WHERE t.kind = 'p' AND (t.revokedAt = ?3 OR t.revokedAt IS NULL) UNION " +
  "SELECT g.id FROM below CROSS JOIN ConnectorGrant g INDEXED BY ConnectorGrantMadeWithId ON g.madeWithId = below.id " +
  "WHERE g.revokedAt = ?3 OR g.revokedAt IS NULL) ";

/** revokeTokensMadeWith's statement: the account, the root, when it was revoked, now, and the page. */
const REVOKE_MADE_WITH =
  MADE_WITH_BELOW +
  "UPDATE Token SET revokedAt = ?3 WHERE accountId = ?1 AND tokenId IN (" +
  "SELECT b.id FROM below b CROSS JOIN Token x ON x.accountId = ?1 AND x.tokenId = b.id " +
  "WHERE x.revokedAt IS NULL AND (x.expiresAt IS NULL OR x.expiresAt > ?4) LIMIT ?5) RETURNING tokenId";

/**
 * Revoke, at `at`, up to `limit` live personal tokens that came from `root` (revoked at `at`): those it
 * made (madeWithId), those they made, all the way down. Their ids. The walk goes by TokenMadeWithId
 * through every one that wasn't revoked, ended by time or not, and those this revoke already ended
 * (revoked at `at`), so a later page goes past what an earlier one ended. One that ran out is gone
 * through because what it made may still work: its own end can be moved earlier after it made them. It
 * stops at one revoked otherwise, since that revoke ended what it made. Same account only: madeWithId
 * names a token in its maker's account. Another token revoked in the same millisecond is walked through
 * too, which is harmless: what it made, its own revoke ended. The walk reads the whole line below `root`
 * before the page's limit, so a page's reads grow with how many tokens came from it, those kept 90 days
 * past their end included; a real line is a few.
 */
function revokeTokensMadeWith(
  sql: SqlStorage,
  accountId: number,
  root: string,
  at: number,
  now: number,
  limit: number,
): readonly string[] {
  return sql
    .exec<{ tokenId: string }>(
      REVOKE_MADE_WITH,
      accountId,
      root,
      at,
      now,
      limit,
    )
    .toArray()
    .map((r) => r.tokenId);
}

/**
 * `root`, revoked at `at`, and every token and connection that came from it, those that ran out included, since what they made may
 * still be there: revokeTokensMadeWith's walk, whole.
 */
function selectBelow(
  sql: SqlStorage,
  accountId: number,
  root: string,
  at: number,
): readonly string[] {
  return sql
    .exec<{ id: string }>(
      MADE_WITH_BELOW + "SELECT id FROM below",
      accountId,
      root,
      at,
    )
    .toArray()
    .map((r) => r.id);
}

/**
 * What the token `from` made, live, is `to`'s now (a rotation's new token in its place): its revoke
 * ends them. As many as it made, by TokenMadeWithId.
 */
function moveTokensMadeWith(
  sql: SqlStorage,
  accountId: number,
  from: string,
  to: string,
): void {
  sql.exec(
    "UPDATE Token INDEXED BY TokenMadeWithId SET madeWithId = ? WHERE accountId = ? AND madeWithId = ? AND revokedAt IS NULL",
    to,
    accountId,
    from,
  );
}

/** End every credential of the account: personal tokens revoked, sessions deleted. Returns the ids ended. */
function revokeAllTokens(
  sql: SqlStorage,
  accountId: number,
  now: number,
): readonly string[] {
  const revoked = sql
    .exec<{ tokenId: string }>(
      "UPDATE Token INDEXED BY TokenEnd SET revokedAt = ? WHERE accountId = ? AND kind = 'p' AND revokedAt IS NULL RETURNING tokenId",
      now,
      accountId,
    )
    .toArray();
  const ended = sql
    .exec<{ tokenId: string }>(
      "DELETE FROM Token INDEXED BY TokenSession WHERE accountId = ? AND kind = 's' RETURNING tokenId",
      accountId,
    )
    .toArray();
  return [...revoked, ...ended].map((r) => r.tokenId);
}

/** Record that the token made `agentId`, or issued it a token; the first time stands. */
function insertTokenAgent(
  sql: SqlStorage,
  tokenId: string,
  agentId: number,
  at: number,
): boolean {
  return (
    sql
      .exec(
        "INSERT INTO TokenAgent (tokenId, agentId, at) VALUES (?, ?, ?) ON CONFLICT (tokenId, agentId) DO NOTHING RETURNING agentId",
        tokenId,
        agentId,
        at,
      )
      .toArray().length > 0
  );
}

/** The agents the token made or issued a token for, with ids past `after`, by id. */
function pageTokenAgents(
  sql: SqlStorage,
  tokenId: string,
  after: number,
  limit: number,
): readonly Credential.TokenAgent[] {
  return sql
    .exec<Credential.TokenAgent>(
      "SELECT agentId, at FROM TokenAgent WHERE tokenId = ? AND agentId > ? ORDER BY agentId LIMIT ?",
      tokenId,
      after,
      limit,
    )
    .toArray();
}

/**
 * Record that a token of this person's added computer `runnerId` of `ownerId` (githost#549); a repeat,
 * as a computer collects again, changes nothing.
 */
function insertTokenRunner(
  sql: SqlStorage,
  row: Credential.TokenRunner & { readonly name: string; readonly at: number },
): void {
  sql.exec(
    "INSERT INTO TokenRunner (tokenId, ownerId, runnerId, name, at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (tokenId, runnerId) DO NOTHING",
    row.tokenId,
    row.ownerId,
    row.runnerId,
    row.name,
    row.at,
  );
}

/** Whether token `tokenId` (null: any of this person's) added a computer that's still recorded. */
function hasTokenRunners(sql: SqlStorage, tokenId: string | null): boolean {
  return (
    (tokenId === null
      ? sql.exec("SELECT 1 FROM TokenRunner LIMIT 1")
      : sql.exec("SELECT 1 FROM TokenRunner WHERE tokenId = ? LIMIT 1", tokenId)
    ).toArray().length > 0
  );
}

/**
 * A page of the computers token `tokenId` (null: every token of this person's) added, past `after`, in
 * the key's order.
 */
function pageTokenRunners(
  sql: SqlStorage,
  tokenId: string | null,
  after: { readonly tokenId: string; readonly runnerId: string } | null,
  limit: number,
): readonly Credential.TokenRunner[] {
  const columns = "SELECT tokenId, ownerId, runnerId FROM TokenRunner ";
  if (tokenId !== null)
    return sql
      .exec<Credential.TokenRunner>(
        columns +
          "WHERE tokenId = ? AND runnerId > ? ORDER BY runnerId LIMIT ?",
        tokenId,
        after?.runnerId ?? "",
        limit,
      )
      .toArray();
  return sql
    .exec<Credential.TokenRunner>(
      columns +
        "WHERE (tokenId, runnerId) > (?, ?) ORDER BY tokenId, runnerId LIMIT ?",
      after?.tokenId ?? "",
      after?.runnerId ?? "",
      limit,
    )
    .toArray();
}

/** Forget a computer a token added: its owner has heard the token ended. */
function deleteTokenRunner(
  sql: SqlStorage,
  row: { readonly tokenId: string; readonly runnerId: string },
): void {
  sql.exec(
    "DELETE FROM TokenRunner WHERE tokenId = ? AND runnerId = ?",
    row.tokenId,
    row.runnerId,
  );
}

/** The most of a token's line kept with what it made. */
const LINE_MAX = 100;

/**
 * A token's or a connection's line at this account: itself, what made it (madeWithId), and so on up, at most LINE_MAX. By
 * primary key, a row a step.
 */
function selectLine(sql: SqlStorage, ref: Credential.Ref): readonly string[] {
  return sql
    .exec<{ id: string }>(
      "WITH RECURSIVE up(id, n) AS (SELECT ?2, 1 UNION ALL " +
        "SELECT t.madeWithId, up.n + 1 FROM up CROSS JOIN Token t ON t.accountId = ?1 AND t.tokenId = up.id " +
        "WHERE t.madeWithId IS NOT NULL AND up.n < ?3 UNION ALL " +
        "SELECT g.madeWithId, up.n + 1 FROM up CROSS JOIN ConnectorGrant g ON g.id = up.id " +
        "WHERE g.madeWithId IS NOT NULL AND up.n < ?3) SELECT id FROM up ORDER BY n",
      ref.accountId,
      ref.tokenId,
      LINE_MAX,
    )
    .toArray()
    .map((r) => r.id);
}

/** Delete the web session with this hash, if there is one. */
function deleteTokenSession(
  sql: SqlStorage,
  accountId: number,
  hash: string,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "DELETE FROM Token WHERE accountId = ? AND kind = 's' AND hash = ? RETURNING " +
        TOKEN_COLUMNS,
      accountId,
      hash,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

/** Delete the web sessions a personal token's sign-in opened (its rotation or revocation ends them). */
function deleteSessionsOpenedBy(sql: SqlStorage, ref: Credential.Ref): number {
  return sql
    .exec<{ tokenId: string }>(
      "DELETE FROM Token WHERE accountId = ? AND kind = 's' AND openedBy = ? RETURNING tokenId",
      ref.accountId,
      ref.tokenId,
    )
    .toArray().length;
}

/**
 * Delete the web sessions signed in with a method, by its digest (signin-changes.ts identityId), up to
 * `until`: one after it signed in with the method linked again. One from before a session kept how it
 * signed in may have used this method too, so it goes as well.
 */
function deleteSessionsSignedInWith(
  sql: SqlStorage,
  accountId: number,
  identity: string,
  until: number,
): number {
  return sql
    .exec<{ tokenId: string }>(
      "DELETE FROM Token INDEXED BY TokenSignedIn WHERE accountId = ? AND kind = 's' AND openedBy IS NULL " +
        "AND createdAt <= ? AND (signInIdentity = ? OR signInProvider IS NULL) RETURNING tokenId",
      accountId,
      until,
      identity,
    )
    .toArray().length;
}

/** A web session as its person's list reads it, with the token that opened it by name. */
type WebSessionRow = {
  readonly tokenId: string;
  readonly hash: string;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly expiresAt: number;
  readonly openedBy: string | null;
  readonly openerName: string | null;
  readonly signInAgent: string | null;
  readonly signInPlace: string | null;
  readonly signInProvider: string | null;
  readonly signInLink: number;
};

const WEB_SESSION_COLUMNS =
  "s.tokenId, s.hash, s.createdAt, s.lastUsedAt, s.expiresAt, s.openedBy, o.name AS openerName, " +
  "s.signInAgent, s.signInPlace, s.signInProvider, s.signInLink";

/** The account's live web sessions its person signed in to, the newest `limit`. */
function selectSignedIn(
  sql: SqlStorage,
  accountId: number,
  now: number,
  limit: number,
): readonly WebSessionRow[] {
  return sql
    .exec<WebSessionRow>(
      "SELECT " +
        WEB_SESSION_COLUMNS +
        " FROM Token AS s INDEXED BY TokenSignedIn LEFT JOIN Token AS o ON o.accountId = s.accountId AND o.tokenId = s.openedBy " +
        "WHERE s.accountId = ? AND s.kind = 's' AND s.openedBy IS NULL AND s.expiresAt > ? " +
        "ORDER BY s.createdAt DESC, s.tokenId DESC LIMIT ?",
      accountId,
      now,
      limit,
    )
    .toArray();
}

/** Where a page of the sessions tokens opened starts after: the last one's time and id. */
interface WebSessionKey {
  readonly createdAt: number;
  readonly tokenId: string;
}

/** A page of the live web sessions one of the account's tokens opened, newest first. */
function pageOpenedBy(
  sql: SqlStorage,
  opener: Credential.Ref,
  after: WebSessionKey | null,
  now: number,
  limit: number,
): readonly WebSessionRow[] {
  return sql
    .exec<WebSessionRow>(
      "SELECT " +
        WEB_SESSION_COLUMNS +
        " FROM Token AS s INDEXED BY TokenOpenedBy LEFT JOIN Token AS o ON o.accountId = s.accountId AND o.tokenId = s.openedBy " +
        "WHERE s.accountId = ? AND s.openedBy = ? AND s.kind = 's' AND (s.createdAt, s.tokenId) < (?, ?) AND s.expiresAt > ? " +
        "ORDER BY s.createdAt DESC, s.tokenId DESC LIMIT ?",
      opener.accountId,
      opener.tokenId,
      after?.createdAt ?? Number.MAX_SAFE_INTEGER,
      after?.tokenId ?? "",
      now,
      limit,
    )
    .toArray();
}

/** The next of the account's tokens, by id, with a live web session it opened; undefined after the last. */
function nextOpener(
  sql: SqlStorage,
  accountId: number,
  after: string,
  now: number,
): string | undefined {
  return sql
    .exec<{ openedBy: string }>(
      "SELECT openedBy FROM Token INDEXED BY TokenOpenedBy " +
        "WHERE accountId = ? AND openedBy > ? AND kind = 's' AND expiresAt > ? ORDER BY openedBy LIMIT 1",
      accountId,
      after,
      now,
    )
    .toArray()[0]?.openedBy;
}

/** A token's name, or "" where it's gone. */
function selectTokenName(sql: SqlStorage, ref: Credential.Ref): string {
  return (
    sql
      .exec<{ name: string }>(
        "SELECT name FROM Token WHERE accountId = ? AND tokenId = ?",
        ref.accountId,
        ref.tokenId,
      )
      .toArray()[0]?.name ?? ""
  );
}

/** How many live web sessions a token opened, the newest `most` counted, their last use, and whether `asking` (a hash) is one. */
function countOpenedBy(
  sql: SqlStorage,
  opener: Credential.Ref,
  asking: string | null,
  now: number,
  most: number,
): {
  readonly n: number;
  readonly lastUsedAt: number;
  readonly current: 0 | 1;
} {
  return sql
    .exec<{ n: number; lastUsedAt: number; current: 0 | 1 }>(
      "SELECT count(*) AS n, coalesce(max(used), 0) AS lastUsedAt, coalesce(max(hash = ?), 0) AS current FROM (" +
        "SELECT hash, coalesce(lastUsedAt, createdAt) AS used FROM Token INDEXED BY TokenOpenedBy " +
        "WHERE accountId = ? AND openedBy = ? AND kind = 's' AND expiresAt > ? ORDER BY createdAt DESC, tokenId DESC LIMIT ?)",
      asking ?? "",
      opener.accountId,
      opener.tokenId,
      now,
      most,
    )
    .one();
}

/** Delete one web session by its id: what it was, or undefined where the account has no such session. */
function deleteSessionById(
  sql: SqlStorage,
  ref: Credential.Ref,
): { readonly openedBy: string | null } | undefined {
  return sql
    .exec<{ openedBy: string | null }>(
      "DELETE FROM Token WHERE accountId = ? AND tokenId = ? AND kind = 's' RETURNING openedBy",
      ref.accountId,
      ref.tokenId,
    )
    .toArray()[0];
}

/** Delete the account's web sessions that expired before `now` (as new ones are made). */
function deleteExpiredTokenSessions(
  sql: SqlStorage,
  accountId: number,
  now: number,
): number {
  return sql
    .exec<{ tokenId: string }>(
      "DELETE FROM Token INDEXED BY TokenSession WHERE accountId = ? AND kind = 's' AND expiresAt < ? RETURNING tokenId",
      accountId,
      now,
    )
    .toArray().length;
}

/**
 * One page of personal tokens that ended more than ENDED_TOKEN_KEEP_MS before `now`, oldest first.
 * Returns how many were deleted; fewer than a page means none are left.
 */
function pruneEndedTokens(sql: SqlStorage, now: number): number {
  const deleted = sql
    .exec<{ tokenId: string }>(
      "DELETE FROM Token WHERE rowid IN (SELECT rowid FROM Token WHERE kind = 'p' AND " +
        ENDED +
        " <= ? ORDER BY " +
        ENDED +
        " LIMIT ?) RETURNING tokenId",
      now - ENDED_TOKEN_KEEP_MS,
      RETENTION_PAGE,
    )
    .toArray();
  // The computers a token added go with it: they ended at its end, and nothing asks after them since.
  if (hasTokenRunners(sql, null))
    for (const { tokenId } of deleted)
      sql.exec("DELETE FROM TokenRunner WHERE tokenId = ?", tokenId);
  return deleted.length;
}

/** The retention pass's wake mark. */
type CredentialRetentionVal = {
  readonly accountId: number;
  readonly dueAt: number;
  readonly generation: number;
};

const RETENTION_COLUMNS = "accountId, dueAt, generation";

function selectRetention(
  sql: SqlStorage,
  accountId: number,
): CredentialRetentionVal | undefined {
  return sql
    .exec<CredentialRetentionVal>(
      "SELECT " +
        RETENTION_COLUMNS +
        " FROM CredentialRetention WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

function upsertRetention(
  sql: SqlStorage,
  mark: CredentialRetentionVal,
): CredentialRetentionVal {
  return sql
    .exec<CredentialRetentionVal>(
      "INSERT INTO CredentialRetention (" +
        RETENTION_COLUMNS +
        ") VALUES (?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET " +
        "dueAt = excluded.dueAt, generation = excluded.generation RETURNING " +
        RETENTION_COLUMNS,
      mark.accountId,
      mark.dueAt,
      mark.generation,
    )
    .one();
}

function deleteRetention(
  sql: SqlStorage,
  accountId: number,
): CredentialRetentionVal | undefined {
  return sql
    .exec<CredentialRetentionVal>(
      "DELETE FROM CredentialRetention WHERE accountId = ? RETURNING " +
        RETENTION_COLUMNS,
      accountId,
    )
    .toArray()[0];
}

/**
 * When the oldest ended personal token of the account is due to go; null when none has ended or will.
 * The first of TokenEnded, which holds this account's alone, so one row however many there are. The
 * range passes over the tokens that never end: nulls come first.
 */
function selectNextEndedDue(sql: SqlStorage, accountId: number): number | null {
  const row = sql
    .exec<{ ended: number }>(
      "SELECT " +
        ENDED +
        " AS ended FROM Token INDEXED BY TokenEnded WHERE accountId = ? AND kind = 'p' AND " +
        ENDED +
        " >= 0 ORDER BY " +
        ENDED +
        " LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? null : row.ended + ENDED_TOKEN_KEEP_MS;
}

const SESSION_TOKEN_COLUMNS = "accountId, hash, session, createdAt, expiresAt";

/** Expired session tokens one mint deletes, at most. */
const PRUNE_SESSION_TOKENS = 20;

/** Keep a session token's hash; a few expired ones go first. */
function insertSessionToken(
  sql: SqlStorage,
  token: Credential.SessionTokenVal,
): Credential.SessionTokenVal {
  sql
    .exec(
      "DELETE FROM SessionToken WHERE accountId = ? AND hash IN (SELECT hash FROM SessionToken " +
        "WHERE accountId = ? AND expiresAt <= ? LIMIT ?) RETURNING hash",
      token.accountId,
      token.accountId,
      token.createdAt,
      PRUNE_SESSION_TOKENS,
    )
    .toArray();
  return sql
    .exec<Credential.SessionTokenVal>(
      "INSERT INTO SessionToken (" +
        SESSION_TOKEN_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?) RETURNING " +
        SESSION_TOKEN_COLUMNS,
      token.accountId,
      token.hash,
      token.session,
      token.createdAt,
      token.expiresAt,
    )
    .one();
}

/** A session token by its hash, expired or not; undefined when none has it. */
function selectSessionToken(
  sql: SqlStorage,
  hash: string,
): Credential.SessionTokenVal | undefined {
  return sql
    .exec<Credential.SessionTokenVal>(
      "SELECT " + SESSION_TOKEN_COLUMNS + " FROM SessionToken WHERE hash = ?",
      hash,
    )
    .toArray()[0];
}

const BROWSER_COLUMNS =
  "accountId, hash, session, next, createdAt, expiresAt, token, grantVersion";

/** Expired browser codes or sessions one insert deletes, at most. */
const PRUNE_BROWSER = 20;

/** The browser tables: a sign-in code's, or a browser session's. */
type BrowserTable = "BrowserCode" | "BrowserSession";

/** Keep a browser code's or session's hash; a few expired ones go first. */
function insertBrowser(
  sql: SqlStorage,
  table: BrowserTable,
  row: Credential.BrowserVal,
): void {
  sql
    .exec(
      "DELETE FROM " +
        table +
        " WHERE accountId = ? AND hash IN (SELECT hash FROM " +
        table +
        " WHERE accountId = ? AND expiresAt <= ? LIMIT ?)",
      row.accountId,
      row.accountId,
      row.createdAt,
      PRUNE_BROWSER,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO " +
        table +
        " (" +
        BROWSER_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      row.accountId,
      row.hash,
      row.session,
      row.next,
      row.createdAt,
      row.expiresAt,
      row.token,
      row.grantVersion,
    )
    .toArray();
}

/** A browser session by its hash, expired or not; undefined when none has it. */
function selectBrowserSession(
  sql: SqlStorage,
  accountId: number,
  hash: string,
): Credential.BrowserVal | undefined {
  return sql
    .exec<Credential.BrowserVal>(
      "SELECT " +
        BROWSER_COLUMNS +
        " FROM BrowserSession WHERE accountId = ? AND hash = ?",
      accountId,
      hash,
    )
    .toArray()[0];
}

/**
 * Take a sign-in code by its hash: deleted as it's read, in the one statement, so it's used once
 * however many ask at once. Expired or not; undefined when none has it (used, or never made).
 */
function takeBrowserCode(
  sql: SqlStorage,
  accountId: number,
  hash: string,
): Credential.BrowserVal | undefined {
  return sql
    .exec<Credential.BrowserVal>(
      "DELETE FROM BrowserCode WHERE accountId = ? AND hash = ? RETURNING " +
        BROWSER_COLUMNS,
      accountId,
      hash,
    )
    .toArray()[0];
}

/** End a session's browser sessions and codes at once (its stop, a sign-out). How many went. */
function deleteBrowserOf(
  sql: SqlStorage,
  accountId: number,
  session: string,
): number {
  let n = 0;
  for (const table of ["BrowserCode", "BrowserSession"] as const)
    n += sql
      .exec(
        "DELETE FROM " +
          table +
          " WHERE accountId = ? AND session = ? RETURNING hash",
        accountId,
        session,
      )
      .toArray().length;
  return n;
}

/** One browser session by its hash, ended now (a sign-out from the browser). */
function deleteBrowserSession(
  sql: SqlStorage,
  accountId: number,
  hash: string,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM BrowserSession WHERE accountId = ? AND hash = ? RETURNING hash",
        accountId,
        hash,
      )
      .toArray().length > 0
  );
}

/** Delete the agent session token with this hash (it was found leaked); whether there was one. */
function deleteSessionTokenByHash(
  sql: SqlStorage,
  accountId: number,
  hash: string,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM SessionToken WHERE accountId = ? AND hash = ? RETURNING hash",
        accountId,
        hash,
      )
      .toArray().length > 0
  );
}

export type {
  TokenPage as Page,
  CredentialRetentionVal as RetentionVal,
  WebSessionRow,
  WebSessionKey,
};
export {
  LINE_MAX,
  credentialMigrations as migrations,
  selectTokenByHash as selectByHash,
  selectTokenByAppId as selectByAppId,
  selectToken as select,
  insertToken as insert,
  revokeTokensMadeBy,
  revokeTokensNotMadeBy,
  MADE_WITH_BELOW,
  revokeTokensMadeWith,
  selectBelow,
  REVOKE_MADE_WITH,
  moveTokensMadeWith,
  touchToken as touch,
  slideSession as slide,
  countLiveTokens as countLive,
  listTokens as list,
  revokeToken as revoke,
  markReplaced,
  changeToken as change,
  revokeAllTokens as revokeAll,
  insertTokenAgent,
  insertTokenRunner,
  hasTokenRunners,
  pageTokenRunners,
  deleteTokenRunner,
  pageTokenAgents,
  selectLine,
  deleteTokenSession as deleteSession,
  noteSignIn,
  selectSignedIn,
  pageOpenedBy,
  nextOpener,
  selectTokenName,
  countOpenedBy,
  deleteSessionById,
  deleteSessionTokenByHash,
  deleteSessionsOpenedBy,
  deleteSessionsSignedInWith,
  deleteExpiredTokenSessions as deleteExpiredSessions,
  pruneEndedTokens as pruneEnded,
  selectRetention,
  upsertRetention,
  deleteRetention,
  selectNextEndedDue as nextEndedDue,
  insertSessionToken,
  selectSessionToken,
  insertBrowser,
  selectBrowserSession,
  takeBrowserCode,
  deleteBrowserOf,
  deleteBrowserSession,
  MAX_LIVE_TOKENS,
  ENDED_TOKEN_KEEP_MS,
  RETENTION_PAGE,
  usedSince,
  everUsed,
  markUsed,
};
