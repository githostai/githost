// The warning before agents' tokens run out: its DO SQL (migrations/credential).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Credential from "./credential.ts";

/** The next time an agent looks at its tokens' end, and the generation of the message that wakes it. */
type EndingWake = {
  readonly accountId: number;
  readonly dueAt: number;
  readonly generation: number;
  /** The end its person's list has for it; null: it isn't in the list. */
  readonly toldEnd: number | null;
};

const WAKE_COLUMNS = "accountId, dueAt, generation, toldEnd";

function selectWake(
  sql: SqlStorage,
  accountId: number,
): EndingWake | undefined {
  return sql
    .exec<EndingWake>(
      "SELECT " + WAKE_COLUMNS + " FROM TokenEndingWake WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

function upsertWake(sql: SqlStorage, wake: EndingWake): void {
  sql.exec(
    "INSERT INTO TokenEndingWake (" +
      WAKE_COLUMNS +
      ") VALUES (?, ?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET " +
      "dueAt = excluded.dueAt, generation = excluded.generation, toldEnd = excluded.toldEnd",
    wake.accountId,
    wake.dueAt,
    wake.generation,
    wake.toldEnd,
  );
}

/**
 * When the account's personal tokens end, the last of them, run out or not; null when one never does,
 * or all are revoked. Two rows read, however many tokens there are (TokenEnd).
 */
function selectLastEnd(sql: SqlStorage, accountId: number): number | null {
  const row = sql
    .exec<{ lastEnd: number | null; endless: number }>(
      "SELECT (SELECT max(expiresAt) FROM Token INDEXED BY TokenEnd WHERE accountId = ?1 AND kind = 'p' AND revokedAt IS NULL) AS lastEnd, " +
        "EXISTS (SELECT 1 FROM Token INDEXED BY TokenEnd WHERE accountId = ?1 AND kind = 'p' AND revokedAt IS NULL AND expiresAt IS NULL) AS endless",
      accountId,
    )
    .one();
  return row.endless === 1 ? null : row.lastEnd;
}

/**
 * When any of the account's live personal tokens was last used; null: none ever was. A row for each live
 * token (TokenEnd), and none for the ended ones kept.
 */
function selectLastUsed(
  sql: SqlStorage,
  accountId: number,
  now: number,
): number | null {
  return sql
    .exec<{ usedAt: number | null }>(
      "SELECT max(usedAt) AS usedAt FROM (" +
        "SELECT max(lastUsedAt) AS usedAt FROM Token INDEXED BY TokenEnd WHERE accountId = ?1 AND kind = 'p' AND revokedAt IS NULL AND expiresAt IS NULL " +
        "UNION ALL SELECT max(lastUsedAt) FROM Token INDEXED BY TokenEnd WHERE accountId = ?1 AND kind = 'p' AND revokedAt IS NULL AND expiresAt > ?2)",
      accountId,
      now,
    )
    .one().usedAt;
}

/**
 * Move to `end` the end of the personal tokens that end last, run out or not, and answer how many: an
 * earlier end among the rest was chosen for its token, and stays. Never a revoked or a replaced one
 * (both are revoked), and none while one never ends or ends later than `end`.
 */
function moveLastEnd(sql: SqlStorage, accountId: number, end: number): number {
  return sql
    .exec<{ tokenId: string }>(
      "UPDATE Token SET expiresAt = ? WHERE accountId = ? AND kind = 'p' AND revokedAt IS NULL " +
        "AND expiresAt < ? AND expiresAt = (SELECT max(expiresAt) FROM Token WHERE accountId = ? " +
        "AND kind = 'p' AND revokedAt IS NULL) AND NOT EXISTS (SELECT 1 FROM Token WHERE accountId = ? " +
        "AND kind = 'p' AND revokedAt IS NULL AND expiresAt IS NULL) RETURNING tokenId",
      end,
      accountId,
      end,
      accountId,
      accountId,
    )
    .toArray().length;
}

/**
 * Whoever else's tokens the account's own came from, live or run out: who made each with a token of
 * theirs, or, for one an agent made, whose token its line began with. Never one of `known`. Each
 * token that isn't revoked is read once (TokenEnd).
 */
function selectGivers(
  sql: SqlStorage,
  accountId: number,
  known: readonly number[],
  limit: number,
): readonly number[] {
  return sql
    .exec<{ giver: number }>(
      "SELECT DISTINCT coalesce(originBy, madeBy) AS giver FROM Token INDEXED BY TokenEnd " +
        "WHERE accountId = ? AND kind = 'p' AND revokedAt IS NULL " +
        "AND (originBy IS NOT NULL OR (madeWith = 'token' AND madeBy IS NOT NULL)) " +
        "AND coalesce(originBy, madeBy) NOT IN (SELECT value FROM json_each(?)) LIMIT ?",
      accountId,
      JSON.stringify(known),
      limit,
    )
    .toArray()
    .map((row) => row.giver);
}

/** Record what an agent says of its tokens' end; false when it said the same before. */
function upsertEnding(sql: SqlStorage, body: Credential.EndingBody): boolean {
  return (
    sql
      .exec(
        "INSERT INTO EndingAgent (agentId, login, chain, givers, endsAt, warning, madeAt, usedAt, told) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0) " +
          "ON CONFLICT (agentId) DO UPDATE SET login = excluded.login, chain = excluded.chain, givers = excluded.givers, endsAt = excluded.endsAt, " +
          "warning = excluded.warning, usedAt = excluded.usedAt, told = 0, refused = NULL " +
          "WHERE endsAt <> excluded.endsAt OR warning <> excluded.warning RETURNING agentId",
        body.agentId,
        body.login,
        JSON.stringify(body.chain),
        JSON.stringify(body.givers),
        body.endsAt,
        body.warning,
        body.madeAt,
        body.usedAt,
      )
      .toArray().length > 0
  );
}

/** Forget an agent: its tokens end at another time now, or never. */
function deleteEnding(sql: SqlStorage, agentId: number): void {
  sql.exec("DELETE FROM EndingAgent WHERE agentId = ?", agentId);
}

type EndingAgentRow = {
  readonly agentId: number;
  readonly login: string;
  readonly chain: string;
  readonly givers: string | null;
  readonly endsAt: number;
  readonly madeAt: number;
  readonly usedAt: number | null;
  readonly until: number | null;
  readonly refused: string | null;
  readonly madeWith: Credential.MadeWithEnded | null;
};

/** An agent of the list as it's kept: `givenWith` is asked of its givers (ending-ops.ts). */
type EndingRow = Omit<Credential.EndingListed, "givenWith"> & {
  readonly chain: readonly number[];
  /** Null: not known yet, for an agent told of before githost#618 (0015-ending-givers). */
  readonly givers: readonly number[] | null;
};

/**
 * Whether a token of this account's (?1), or an app they connected, that made one of `agents`, or gave it a
 * token, was revoked since, or is gone (an ended token's row is kept 90 days, a connection's not for long). What a stolen token made reads so.
 */
const madeWithOf = (agents: string): string =>
  "(SELECT CASE WHEN sum(t.revokedAt IS NOT NULL OR g.revokedAt IS NOT NULL) > 0 THEN 'revoked' " +
  "WHEN sum(t.tokenId IS NULL AND g.id IS NULL) > 0 THEN 'gone' END FROM TokenAgent AS a " +
  "LEFT JOIN Token AS t ON t.accountId = ?1 AND t.tokenId = a.tokenId " +
  "LEFT JOIN ConnectorGrant AS g ON g.id = a.tokenId " +
  "WHERE " +
  agents +
  ")";

/** Decode a column this file wrote: a JSON list of account ids. */
function idsOf(text: string): readonly number[] {
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value)) throw new Error("EndingAgent: malformed ids");
  return value.map(Number);
}

/** For each of `agents`, an agent's id and those above it: whether a token that made one ended. */
function selectMadeWith(
  sql: SqlStorage,
  accountId: number,
  agents: readonly (readonly number[])[],
): readonly (Credential.MadeWithEnded | null)[] {
  return sql
    .exec<{ madeWith: Credential.MadeWithEnded | null }>(
      "SELECT " +
        madeWithOf("a.agentId IN (SELECT value FROM json_each(i.value))") +
        " AS madeWith FROM json_each(?2) AS i ORDER BY i.key",
      accountId,
      JSON.stringify(agents),
    )
    .toArray()
    .map((row) => row.madeWith);
}

/** The agents whose tokens end or have ended, soonest first, the never used first in each group. */
function selectEnding(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): readonly EndingRow[] {
  return sql
    .exec<EndingAgentRow>(
      "SELECT agentId, login, chain, givers, endsAt, madeAt, usedAt, until, refused, " +
        madeWithOf(
          "a.agentId = e.agentId OR a.agentId IN (SELECT value FROM json_each(e.chain))",
        ) +
        " AS madeWith FROM EndingAgent AS e ORDER BY endsAt, madeWith IS NULL, usedAt IS NOT NULL, login LIMIT ?2",
      accountId,
      limit,
    )
    .toArray()
    .map(({ chain, givers, ...row }) => ({
      ...row,
      chain: idsOf(chain),
      givers: givers === null ? null : idsOf(givers),
    }));
}

/** Mark an agent of the list to be carried on until `until`; false when it isn't there. */
function markCarried(sql: SqlStorage, agentId: number, until: number): boolean {
  return (
    sql
      .exec(
        "UPDATE EndingAgent SET until = ?, refused = NULL WHERE agentId = ? RETURNING agentId",
        until,
        agentId,
      )
      .toArray().length > 0
  );
}

/** The next agents to carry on, with ids past `after`, by id. */
function selectCarried(
  sql: SqlStorage,
  after: number,
  limit: number,
): readonly { readonly agentId: number; readonly until: number }[] {
  return sql
    .exec<{ agentId: number; until: number }>(
      "SELECT agentId, until FROM EndingAgent WHERE until IS NOT NULL AND agentId > ? ORDER BY agentId LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/** Its Account said it can't be carried on, and why. */
function markRefused(sql: SqlStorage, agentId: number, why: string): void {
  sql.exec(
    "UPDATE EndingAgent SET until = NULL, refused = ? WHERE agentId = ?",
    why,
    agentId,
  );
}

/** The agents of one warning that no notice has counted: how many, and one's login. */
/** Whether any agent of this end and warning waits to be told of. One row read. */
function hasUntold(
  sql: SqlStorage,
  endsAt: number,
  warning: Credential.EndingWarning,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM EndingAgent WHERE endsAt = ? AND warning = ? AND told = 0 LIMIT 1",
        endsAt,
        warning,
      )
      .toArray().length > 0
  );
}

/** Up to `limit` of the agents of this end and warning not told of yet, by the index. */
function pageUntold(
  sql: SqlStorage,
  endsAt: number,
  warning: Credential.EndingWarning,
  limit: number,
): { readonly agentId: number; readonly login: string }[] {
  return sql
    .exec<{ agentId: number; login: string }>(
      "SELECT agentId, login FROM EndingAgent WHERE endsAt = ? AND warning = ? AND told = 0 LIMIT ?",
      endsAt,
      warning,
      limit,
    )
    .toArray();
}

/** These agents have been told of. */
function markTold(sql: SqlStorage, agentIds: readonly number[]): void {
  if (agentIds.length === 0) return;
  sql.exec(
    "UPDATE EndingAgent SET told = 1 WHERE agentId IN (SELECT value FROM json_each(?))",
    JSON.stringify(agentIds),
  );
}

/** Forget the agents whose tokens ended before `before`. */
function pruneEnding(sql: SqlStorage, before: number): void {
  sql.exec("DELETE FROM EndingAgent WHERE endsAt < ?", before);
}

export type { EndingRow };
export {
  deleteEnding,
  hasUntold,
  markCarried,
  markRefused,
  markTold,
  moveLastEnd,
  pageUntold,
  pruneEnding,
  selectCarried,
  selectEnding,
  selectGivers,
  selectLastEnd,
  selectLastUsed,
  selectMadeWith,
  selectWake,
  upsertEnding,
  upsertWake,
};
