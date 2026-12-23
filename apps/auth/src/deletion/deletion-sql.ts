// The deletion aspect's DO SQL: OrgDeletion, one row while an organization is deleted. Every statement
// is by the account's key.

import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/deletion/0001-tables.sql";
import migration0002 from "../../migrations/deletion/0002-removal.sql";
import migration0003 from "../../migrations/deletion/0003-removal-queued.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Deletion from "./deletion.ts";

/** The deletion aspect's migrations, spread into the Domain's list. Append only. */
const deletionMigrations: readonly Migration[] = [
  { aspect: "deletion", version: 1, name: "tables", sql: migration0001 },
  { aspect: "deletion", version: 2, name: "removal", sql: migration0002 },
  {
    aspect: "deletion",
    version: 3,
    name: "removal-queued",
    sql: migration0003,
  },
];

/** The mark, or undefined while the organization stands. */
function selectMark(
  sql: SqlStorage,
  accountId: number,
): Deletion.Mark | undefined {
  return sql
    .exec<{
      at: number;
      byId: number;
      byLogin: string;
      until: number;
    }>(
      "SELECT at, byId, byLogin, until FROM OrgDeletion WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

/** How many of the removal's parts are done, of `parts`. */
function countDone(
  sql: SqlStorage,
  parts: readonly Deletion.RemovalPart[],
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM OrgRemovalPart WHERE doneAt IS NOT NULL AND part IN (SELECT value FROM json_each(?))",
      JSON.stringify(parts),
    )
    .one().n;
}

/** When the removal's first part began; undefined: none has. */
const selectBegan = (sql: SqlStorage): number | undefined =>
  sql
    .exec<{ at: number | null }>(
      "SELECT min(startedAt) AS at FROM OrgRemovalPart",
    )
    .one().at ?? undefined;

/** Set the mark; a repeat keeps the first. Whether it was set now. */
function insertMark(
  sql: SqlStorage,
  accountId: number,
  mark: Deletion.Mark,
): boolean {
  return (
    sql.exec(
      "INSERT INTO OrgDeletion (accountId, at, byId, byLogin, until) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId) DO NOTHING",
      accountId,
      mark.at,
      mark.byId,
      mark.byLogin,
      mark.until,
    ).rowsWritten > 0
  );
}

/** Clear the mark (a restore). Whether there was one. */
function deleteMark(sql: SqlStorage, accountId: number): boolean {
  return (
    sql.exec("DELETE FROM OrgDeletion WHERE accountId = ?", accountId)
      .rowsWritten > 0
  );
}

/** The walk that runs, or undefined. */
function selectWalk(
  sql: SqlStorage,
  accountId: number,
): Deletion.Walk | undefined {
  return sql
    .exec<{ kind: Deletion.WalkKind; after: number; at: number }>(
      "SELECT kind, after, at FROM OrgDeletionWalk WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

/**
 * Start a walk from the first agent, in place of any that runs. A restore keeps the agents the delete was
 * to come back to: one whose answer was lost may be revoked all the same. Any other walk goes through every
 * agent itself, so it starts with none.
 */
function putWalk(
  sql: SqlStorage,
  accountId: number,
  kind: Deletion.WalkKind,
  at: number,
): void {
  sql.exec(
    "INSERT INTO OrgDeletionWalk (accountId, kind, after, at) VALUES (?, ?, 0, ?) " +
      "ON CONFLICT (accountId) DO UPDATE SET kind = excluded.kind, after = 0, at = excluded.at",
    accountId,
    kind,
    at,
  );
  if (kind !== "restore") sql.exec("DELETE FROM OrgDeletionMissed");
}

/** Move the walk begun at `at` past `after`; nothing when a newer one replaced it. */
function advanceWalk(
  sql: SqlStorage,
  accountId: number,
  at: number,
  after: number,
): void {
  sql.exec(
    "UPDATE OrgDeletionWalk SET after = max(after, ?) WHERE accountId = ? AND at = ?",
    after,
    accountId,
    at,
  );
}

/** Have the walk come back to `agentId`, from `askAt`. */
function putMissed(sql: SqlStorage, agentId: number, askAt: number): void {
  sql.exec(
    "INSERT INTO OrgDeletionMissed (agentId, askAt) VALUES (?, ?) " +
      "ON CONFLICT (agentId) DO UPDATE SET askAt = excluded.askAt",
    agentId,
    askAt,
  );
}

/** An agent that has answered: nothing to come back to. */
function deleteMissed(sql: SqlStorage, agentId: number): void {
  sql.exec("DELETE FROM OrgDeletionMissed WHERE agentId = ?", agentId);
}

/** The agents to come back to by `now`, longest waiting first, at most `limit`. */
function missedDue(
  sql: SqlStorage,
  now: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ agentId: number }>(
      "SELECT agentId FROM OrgDeletionMissed WHERE askAt <= ? ORDER BY askAt LIMIT ?",
      now,
      limit,
    )
    .toArray()
    .map((r) => r.agentId);
}

/** When the next agent to come back to is due, or undefined with none left. */
function nextMissed(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ askAt: number }>(
      "SELECT askAt FROM OrgDeletionMissed ORDER BY askAt LIMIT 1",
    )
    .toArray()[0]?.askAt;
}

/** End the walk begun at `at`; nothing when a newer one replaced it. */
function finishWalk(sql: SqlStorage, accountId: number, at: number): void {
  sql.exec(
    "DELETE FROM OrgDeletionWalk WHERE accountId = ? AND at = ?",
    accountId,
    at,
  );
}

/** An agent the delete revoked. */
function insertRevoked(sql: SqlStorage, agentId: number): void {
  sql.exec(
    "INSERT INTO OrgDeletionRevoked (agentId) VALUES (?) ON CONFLICT DO NOTHING",
    agentId,
  );
}

/** Whether the delete heard that it revoked `agentId`. */
function isRevoked(sql: SqlStorage, agentId: number): boolean {
  return (
    sql
      .exec("SELECT agentId FROM OrgDeletionRevoked WHERE agentId = ?", agentId)
      .toArray().length > 0
  );
}

/** The agents the delete revoked after `after`, in id order, at most `limit`. */
function revokedAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ agentId: number }>(
      "SELECT agentId FROM OrgDeletionRevoked WHERE agentId > ? ORDER BY agentId LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.agentId);
}

/** An agent the restore gave back. */
function deleteRevoked(sql: SqlStorage, agentId: number): void {
  sql.exec("DELETE FROM OrgDeletionRevoked WHERE agentId = ?", agentId);
}

/** Begin a part. Whether it began now: a repeat changes nothing. */
function beginPart(
  sql: SqlStorage,
  part: Deletion.RemovalPart,
  now: number,
): boolean {
  return (
    sql.exec(
      "INSERT INTO OrgRemovalPart (part, startedAt) VALUES (?, ?) ON CONFLICT (part) DO NOTHING",
      part,
      now,
    ).rowsWritten > 0
  );
}

function selectPart(
  sql: SqlStorage,
  part: Deletion.RemovalPart,
): Deletion.RemovalProgress | undefined {
  return sql
    .exec<{
      after: number;
      rounds: number;
      startedAt: number;
      doneAt: number | null;
    }>(
      "SELECT after, rounds, startedAt, doneAt FROM OrgRemovalPart WHERE part = ?",
      part,
    )
    .toArray()[0];
}

function movePart(
  sql: SqlStorage,
  part: Deletion.RemovalPart,
  after: number,
  rounds: number,
): void {
  sql.exec(
    "UPDATE OrgRemovalPart SET after = ?, rounds = ? WHERE part = ?",
    after,
    rounds,
    part,
  );
}

/** Nothing of it is left. */
function finishPart(
  sql: SqlStorage,
  part: Deletion.RemovalPart,
  now: number,
): void {
  sql.exec("UPDATE OrgRemovalPart SET doneAt = ? WHERE part = ?", now, part);
}

export {
  selectBegan,
  countDone,
  beginPart,
  selectPart,
  movePart,
  finishPart,
  deletionMigrations as migrations,
  selectMark,
  insertMark,
  deleteMark,
  selectWalk,
  putWalk,
  advanceWalk,
  putMissed,
  deleteMissed,
  missedDue,
  nextMissed,
  finishWalk,
  insertRevoked,
  isRevoked,
  revokedAfter,
  deleteRevoked,
};
