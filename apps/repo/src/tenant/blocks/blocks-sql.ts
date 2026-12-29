// The blocks aspect's tables (migrations/blocks/), and the only code that reads or writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/blocks/0001-blocks.sql";
import migration0002 from "../../../migrations/blocks/0002-blocks-untold.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Blocks from "./blocks.ts";

const migrations: readonly Migration[] = [
  { aspect: "blocks", version: 1, name: "blocks", sql: migration0001 },
  { aspect: "blocks", version: 2, name: "blocks-untold", sql: migration0002 },
];

const COLUMNS =
  "blocked_id AS accountId, blocked_at AS blockedAt, by_id AS byId";

/** Every block, newest first: at most `limit`. */
function selectAll(sql: SqlStorage, limit: number): Blocks.Val[] {
  return sql
    .exec<Blocks.Val>(
      "SELECT " +
        COLUMNS +
        " FROM blocks ORDER BY blocked_at DESC, blocked_id LIMIT ?",
      limit,
    )
    .toArray();
}

function selectOne(sql: SqlStorage, accountId: number): Blocks.Val | undefined {
  return sql
    .exec<Blocks.Val>(
      "SELECT " + COLUMNS + " FROM blocks WHERE blocked_id = ?",
      accountId,
    )
    .toArray()[0];
}

/**
 * Whether any of `ids` is blocked. Every permission check asks (ReachOps.role), so it's kept to a row where nobody is
 * blocked, as nearly everywhere, and otherwise to one more for each id. An IN list, bound or through json_each, reads
 * three or four for each, which nearly doubled a deep agent's check.
 */
function anyBlocked(sql: SqlStorage, ids: readonly number[]): boolean {
  // One row, the first, where anybody is blocked at all; its own statement, so the lookups after it are by key alone.
  if (sql.exec("SELECT 1 FROM blocks LIMIT 1").toArray().length === 0)
    return false;
  return (
    sql
      .exec<{ readonly any: number }>(
        "SELECT " +
          ids
            .map(() => "EXISTS (SELECT 1 FROM blocks WHERE blocked_id = ?)")
            .join(" OR ") +
          " AS any",
        ...ids,
      )
      .one().any === 1
  );
}

function count(sql: SqlStorage): number {
  return sql
    .exec<{ readonly n: number }>("SELECT COUNT(*) AS n FROM blocks")
    .one().n;
}

/** Block them; blocking again changes nothing (no second audit entry). Whether it was new. */
function insert(
  sql: SqlStorage,
  accountId: number,
  byId: number,
  now: number,
): boolean {
  return (
    sql.exec(
      "INSERT INTO blocks (blocked_id, blocked_at, by_id) VALUES (?, ?, ?) ON CONFLICT (blocked_id) DO NOTHING",
      accountId,
      now,
      byId,
    ).rowsWritten > 0
  );
}

/** Unblock them: whether they were blocked. */
function remove(sql: SqlStorage, accountId: number): boolean {
  return (
    sql.exec("DELETE FROM blocks WHERE blocked_id = ?", accountId).rowsWritten >
    0
  );
}

/** Someone whose block the directory hasn't been told of as it is now. */
type Untold = {
  readonly accountId: number;
  readonly n: number;
  /** 1 while they're blocked, 0 once they aren't. */
  readonly blocked: 0 | 1;
};

function anyUntold(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM blocks_untold LIMIT 1").toArray().length > 0;
}

/** Those the directory hasn't been told of, and whether each is blocked now: at most `limit`. */
function selectUntold(sql: SqlStorage, limit: number): Untold[] {
  return sql
    .exec<Untold>(
      "SELECT u.blocked_id AS accountId, u.n, " +
        "EXISTS (SELECT 1 FROM blocks b WHERE b.blocked_id = u.blocked_id) AS blocked " +
        "FROM blocks_untold u ORDER BY u.blocked_id LIMIT ?",
      limit,
    )
    .toArray();
}

/** The directory has this one as it was at `n`: a change since keeps its mark. */
function setTold(sql: SqlStorage, mark: Untold): void {
  sql.exec(
    "DELETE FROM blocks_untold WHERE blocked_id = ? AND n = ?",
    mark.accountId,
    mark.n,
  );
}

export {
  migrations,
  selectAll,
  selectOne,
  selectUntold,
  anyBlocked,
  anyUntold,
  count,
  insert,
  remove,
  setTold,
};
