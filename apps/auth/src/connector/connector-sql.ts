// The connector aspect's DO SQL (migrations/connector/0001-initial.sql), at a person's own object:
// the grants, codes and tokens githost issues as mcp's OAuth authorization server. Plain synchronous
// statements; connector-ops.ts runs each exchange in one transaction, so two refreshes of one token
// can't both see it unused. lineage-sql.ts ends grants and codes too, for everything a leaked token made at once.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import migration0001 from "../../migrations/connector/0001-initial.sql";
import migration0002 from "../../migrations/connector/0002-audit.sql";
import migration0004 from "../../migrations/connector/0004-acts.sql";
import migration0005 from "../../migrations/connector/0005-one-yes.sql";
import migration0006 from "../../migrations/connector/0006-made-with.sql";
import migration0007 from "../../migrations/connector/0007-line-kept.sql";
import * as AuditStart from "../audit/audit-start.ts";
import * as CredentialSql from "../credential/credential-sql.ts";

/** The connector aspect's migrations, spread into the Domain's list. Append only. */
const connectorMigrations: readonly Migration[] = [
  { aspect: "connector", version: 1, name: "initial", sql: migration0001 },
  { aspect: "connector", version: 2, name: "audit", sql: migration0002 },
  { aspect: "connector", version: 3, name: "audit-start", run: startApps },
  { aspect: "connector", version: 4, name: "acts", sql: migration0004 },
  { aspect: "connector", version: 5, name: "one-yes", sql: migration0005 },
  { aspect: "connector", version: 6, name: "made-with", sql: migration0006 },
  { aspect: "connector", version: 7, name: "line-kept", sql: migration0007 },
];

/** The apps connected before connecting one was recorded, those that haven't run out. */
function startApps(storage: DurableObjectStorage): void {
  const { sql } = storage;
  const now = Date.now();
  const [account] = sql
    .exec<{ accountId: number }>(
      "SELECT accountId FROM Account WHERE EXISTS " +
        "(SELECT 1 FROM ConnectorGrant WHERE revokedAt IS NULL AND endsAt > ?)",
      now,
    )
    .toArray();
  if (account === undefined) return;
  const { accountId } = account;
  AuditStart.alreadyThere(storage, accountId, now, () => {
    sql.exec(
      "INSERT INTO audit_entry SELECT 'app', 'account', a.accountId, 'account', a.accountId, NULL, " +
        "json_object('app', g.id, 'client', g.clientId, 'scope', g.scope, 'resource', g.resource, 'endsAt', g.endsAt) " +
        "FROM Account a, ConnectorGrant g WHERE g.revokedAt IS NULL AND g.endsAt > ? ORDER BY g.createdAt",
      now,
    );
  });
}

type GrantRow = {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  scope: string;
  createdAt: number;
  endsAt: number;
  lastUsedAt: number;
  revokedAt: number | null;
  /** What approved it, a MadeWith; null from before that was kept. */
  madeWith: string | null;
  /** The token that approved it, with madeWith "token". */
  madeWithId: string | null;
};

type CodeRow = {
  hash: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  scope: string;
  challenge: string;
  expiresAt: number;
  grantId: string | null;
  /** As the grant it becomes keeps them. */
  madeWith: string | null;
  madeWithId: string | null;
};

type TokenRow = {
  hash: string;
  grantId: string;
  kind: string;
  pair: string;
  expiresAt: number | null;
  rotatedAt: number | null;
  successor: string | null;
  graceUsed: number;
  revokedAt: number | null;
  createdAt: number;
};

const GRANT_COLUMNS =
  "id, clientId, clientName, redirectUri, resource, scope, createdAt, endsAt, lastUsedAt, revokedAt, madeWith, madeWithId";
const CODE_COLUMNS =
  "hash, clientId, clientName, redirectUri, resource, scope, challenge, expiresAt, grantId, madeWith, madeWithId";
const TOKEN_COLUMNS =
  "hash, grantId, kind, pair, expiresAt, rotatedAt, successor, graceUsed, revokedAt, createdAt";

/** A grant that stands, as SQL, for the binds `now, idleSince`. */
const STANDS = "revokedAt IS NULL AND endsAt > ? AND lastUsedAt > ?";

function selectGrant(sql: SqlStorage, id: string): GrantRow | undefined {
  return sql
    .exec<GrantRow>(
      "SELECT " + GRANT_COLUMNS + " FROM ConnectorGrant WHERE id = ?",
      id,
    )
    .toArray()[0];
}

/** The grants that stand, newest first, at most `limit`. */
function selectStanding(
  sql: SqlStorage,
  now: number,
  idleSince: number,
  limit: number,
): GrantRow[] {
  return sql
    .exec<GrantRow>(
      "SELECT " +
        GRANT_COLUMNS +
        " FROM ConnectorGrant WHERE " +
        STANDS +
        " ORDER BY createdAt DESC LIMIT ?",
      now,
      idleSince,
      limit,
    )
    .toArray();
}

function countStanding(
  sql: SqlStorage,
  now: number,
  idleSince: number,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM ConnectorGrant WHERE " + STANDS,
      now,
      idleSince,
    )
    .one().n;
}

function insertGrant(sql: SqlStorage, grant: GrantRow): GrantRow {
  return sql
    .exec<GrantRow>(
      "INSERT INTO ConnectorGrant (" +
        GRANT_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        GRANT_COLUMNS,
      grant.id,
      grant.clientId,
      grant.clientName,
      grant.redirectUri,
      grant.resource,
      grant.scope,
      grant.createdAt,
      grant.endsAt,
      grant.lastUsedAt,
      grant.revokedAt,
      grant.madeWith,
      grant.madeWithId,
    )
    .one();
}

function touchGrant(sql: SqlStorage, id: string, now: number): void {
  sql
    .exec(
      "UPDATE ConnectorGrant SET lastUsedAt = ? WHERE id = ? RETURNING id",
      now,
      id,
    )
    .toArray();
}

/** End a grant and every token it issued; false when it had ended already (or isn't). */
function revokeGrant(sql: SqlStorage, id: string, now: number): boolean {
  const ended = sql
    .exec(
      "UPDATE ConnectorGrant SET revokedAt = ? WHERE id = ? AND revokedAt IS NULL RETURNING id",
      now,
      id,
    )
    .toArray();
  sql
    .exec(
      "UPDATE ConnectorToken SET revokedAt = ? WHERE grantId = ? AND revokedAt IS NULL RETURNING hash",
      now,
      id,
    )
    .toArray();
  if (ended.length > 0) ensurePrune(sql);
  return ended.length > 0;
}

/**
 * End up to `limit` connections that `root`, a token or connection revoked at `at`, approved, or anything that
 * came from it did (CredentialSql.MADE_WITH_BELOW); how many. Their own tokens are refused from here on, since
 * whatever takes one asks whether its connection stands, and connector/prune deletes them: a connection
 * can have hundreds, so they aren't written here.
 */
function revokeGrantsMadeWith(
  sql: SqlStorage,
  accountId: number,
  root: string,
  at: number,
  limit: number,
): number {
  const ended = sql
    .exec(
      CredentialSql.MADE_WITH_BELOW +
        "UPDATE ConnectorGrant SET revokedAt = ?3 WHERE id IN (" +
        "SELECT g.id FROM below b CROSS JOIN ConnectorGrant g INDEXED BY ConnectorGrantMadeWithId ON g.madeWithId = b.id " +
        "WHERE g.revokedAt IS NULL LIMIT ?4) RETURNING id",
      accountId,
      root,
      at,
      limit,
    )
    .toArray().length;
  if (ended > 0) ensurePrune(sql);
  return ended;
}

/** End every grant and token (the account revoked or retired). */
function revokeAll(sql: SqlStorage, now: number): void {
  const ended = sql
    .exec(
      "UPDATE ConnectorGrant SET revokedAt = ? WHERE revokedAt IS NULL RETURNING id",
      now,
    )
    .toArray();
  if (ended.length > 0) ensurePrune(sql);
  sql
    .exec(
      "UPDATE ConnectorToken SET revokedAt = ? WHERE revokedAt IS NULL RETURNING hash",
      now,
    )
    .toArray();
}

/** Keep a new code; unused codes that expired before `stale` go first. */
function insertCode(sql: SqlStorage, code: CodeRow, stale: number): void {
  sql
    .exec(
      "DELETE FROM ConnectorCode WHERE expiresAt < ? AND grantId IS NULL RETURNING hash",
      stale,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO ConnectorCode (" +
        CODE_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING hash",
      code.hash,
      code.clientId,
      code.clientName,
      code.redirectUri,
      code.resource,
      code.scope,
      code.challenge,
      code.expiresAt,
      code.grantId,
      code.madeWith,
      code.madeWithId,
    )
    .toArray();
}

function selectCode(sql: SqlStorage, hash: string): CodeRow | undefined {
  return sql
    .exec<CodeRow>(
      "SELECT " + CODE_COLUMNS + " FROM ConnectorCode WHERE hash = ?",
      hash,
    )
    .toArray()[0];
}

function useCode(sql: SqlStorage, hash: string, grantId: string): void {
  sql
    .exec(
      "UPDATE ConnectorCode SET grantId = ? WHERE hash = ? RETURNING hash",
      grantId,
      hash,
    )
    .toArray();
}

function insertToken(sql: SqlStorage, token: TokenRow): void {
  sql
    .exec(
      "INSERT INTO ConnectorToken (" +
        TOKEN_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING hash",
      token.hash,
      token.grantId,
      token.kind,
      token.pair,
      token.expiresAt,
      token.rotatedAt,
      token.successor,
      token.graceUsed,
      token.revokedAt,
      token.createdAt,
    )
    .toArray();
}

function selectToken(
  sql: SqlStorage,
  hash: string,
  kind: "access" | "refresh",
): TokenRow | undefined {
  return sql
    .exec<TokenRow>(
      "SELECT " +
        TOKEN_COLUMNS +
        " FROM ConnectorToken WHERE hash = ? AND kind = ?",
      hash,
      kind,
    )
    .toArray()[0];
}

/** Has the pair's refresh token been used? */
function pairRotated(sql: SqlStorage, pair: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ConnectorToken WHERE pair = ? AND kind = 'refresh' AND rotatedAt IS NOT NULL",
        pair,
      )
      .toArray().length > 0
  );
}

function revokePair(sql: SqlStorage, pair: string, now: number): void {
  sql
    .exec(
      "UPDATE ConnectorToken SET revokedAt = ? WHERE pair = ? AND revokedAt IS NULL RETURNING hash",
      now,
      pair,
    )
    .toArray();
}

/** A refresh token used: when first, the pair it made, and whether this was the grace retry. */
function rotate(
  sql: SqlStorage,
  hash: string,
  successor: string,
  graceUsed: boolean,
  now: number,
): void {
  sql
    .exec(
      "UPDATE ConnectorToken SET rotatedAt = coalesce(rotatedAt, ?), successor = ?, graceUsed = ? " +
        "WHERE hash = ? RETURNING hash",
      now,
      successor,
      graceUsed ? 1 : 0,
      hash,
    )
    .toArray();
}

/**
 * Queue the pass that removes ended connections (connector/prune), unless one waits already. Every
 * way a connection ends here queues it, and so does a new connection, for those that ended by time.
 */
function ensurePrune(sql: SqlStorage): void {
  QueueSql.ensure(
    sql,
    { type: "connector/prune" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * Up to `limit` connections that no longer stand: revoked, past their end, or idle since before
 * `idleSince`, as connector-ops' `stands` judges them. None of these comes back. A revoked one whose
 * revoke hasn't yet reached all it made isn't among them: the walk down (CredentialSql.MADE_WITH_BELOW)
 * goes through its row, so what's below would be lost with it. The walk's last page queues the prune again.
 */
function selectEnded(
  sql: SqlStorage,
  accountId: number,
  now: number,
  idleSince: number,
  limit: number,
): readonly string[] {
  return sql
    .exec<{ id: string }>(
      "SELECT id FROM ConnectorGrant AS ended WHERE NOT (" +
        STANDS +
        ") AND NOT (revokedAt IS NOT NULL AND (" +
        "EXISTS (SELECT 1 FROM Token t INDEXED BY TokenMadeWithId " +
        "WHERE t.accountId = ? AND t.madeWithId = ended.id AND t.revokedAt IS NULL) OR " +
        "EXISTS (SELECT 1 FROM ConnectorGrant g INDEXED BY ConnectorGrantMadeWithId " +
        "WHERE g.madeWithId = ended.id AND g.revokedAt IS NULL))) LIMIT ?",
      now,
      idleSince,
      accountId,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** Delete up to `limit` of a connection's tokens, by ConnectorTokenGrant; how many went. */
function deleteTokensOf(
  sql: SqlStorage,
  grantId: string,
  limit: number,
): number {
  return sql
    .exec(
      "DELETE FROM ConnectorToken WHERE hash IN (SELECT hash FROM ConnectorToken WHERE grantId = ? LIMIT ?) RETURNING hash",
      grantId,
      limit,
    )
    .toArray().length;
}

/** Delete a connection's own row, once its tokens are gone. */
function deleteGrant(sql: SqlStorage, id: string): void {
  sql
    .exec("DELETE FROM ConnectorGrant WHERE id = ? RETURNING id", id)
    .toArray();
}

export type { CodeRow, GrantRow, TokenRow };
export {
  connectorMigrations as migrations,
  countStanding,
  deleteGrant,
  deleteTokensOf,
  ensurePrune,
  insertCode,
  insertGrant,
  insertToken,
  pairRotated,
  revokeAll,
  revokeGrant,
  revokeGrantsMadeWith,
  revokePair,
  rotate,
  selectCode,
  selectEnded,
  selectGrant,
  selectStanding,
  selectToken,
  touchGrant,
  useCode,
};
