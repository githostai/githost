// The home's agents whose repository count the directory should hear again (views 0008's marks,
// set by triggers on every grant row), and the count itself.
import type { SqlStorage } from "@cloudflare/workers-types";

/** Up to `limit` marked accounts, by id. */
function selectMarks(sql: SqlStorage, limit: number): number[] {
  return sql
    .exec<{ readonly id: number }>(
      "SELECT account_id AS id FROM agent_reach_marks ORDER BY account_id LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** Whether any account is marked. */
function anyMarks(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM agent_reach_marks LIMIT 1").toArray().length > 0
  );
}

/** Forget the marks of `ids`. */
function clearMarks(sql: SqlStorage, ids: readonly number[]): void {
  if (ids.length === 0) return;
  sql.exec(
    "DELETE FROM agent_reach_marks WHERE account_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(ids),
  );
}

/** Mark `ids` again (a write that failed). */
function markAgain(sql: SqlStorage, ids: readonly number[]): void {
  if (ids.length === 0) return;
  sql.exec(
    "INSERT OR IGNORE INTO agent_reach_marks (account_id) SELECT value FROM json_each(?)",
    JSON.stringify(ids),
  );
}

/** Whether a views/agent-reach write is on the queue. */
function selectQueued(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ readonly queued: number }>(
        "SELECT queued FROM agent_reach_state WHERE id = 1",
      )
      .toArray()[0]?.queued === 1
  );
}

function setQueued(sql: SqlStorage, queued: boolean): void {
  sql.exec(
    "UPDATE agent_reach_state SET queued = ? WHERE id = 1",
    queued ? 1 : 0,
  );
}

/**
 * How many repositories the agent `accountId` was added to, as this home knows it: its own rows here, and the grants
 * other Tenants told of (received_grants) of `through`, itself or, for one an agent made, the agent above it that a
 * person made. A role on every repository here isn't among them.
 */
function countReach(
  sql: SqlStorage,
  accountId: number,
  through: number,
): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT (SELECT COUNT(*) FROM access WHERE account_id = ?) + " +
        "(SELECT COUNT(*) FROM received_grants WHERE account_id = ?) AS n",
      accountId,
      through,
    )
    .one().n;
}

/** Mark the agents below `ids` that agents made: what those reach, they do. */
function markBelow(sql: SqlStorage, ids: readonly number[]): void {
  if (ids.length === 0) return;
  sql.exec(
    "INSERT OR IGNORE INTO agent_reach_marks (account_id) SELECT account_id FROM made_agents " +
      "WHERE anchor_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(ids),
  );
}

export {
  anyMarks,
  clearMarks,
  countReach,
  markAgain as mark,
  markBelow,
  selectMarks,
  selectQueued,
  setQueued,
};
