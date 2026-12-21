// The removal aspect's DO SQL: Removal, at most one row. Every statement is by its key.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/removal/0001-initial.sql";
import type * as Removal from "./removal.ts";

/** The removal aspect's migrations, spread into the Domain's list. Append only. */
const removalMigrations: readonly Migration[] = [
  { aspect: "removal", version: 1, name: "initial", sql: migration0001 },
];

function selectRemoval(
  sql: SqlStorage,
  accountId: number,
): Removal.Val | undefined {
  const row = sql
    .exec<{
      readonly step: Removal.Step;
      readonly cause: string;
    }>("SELECT step, cause FROM Removal WHERE accountId = ?", accountId)
    .toArray()[0];
  if (row === undefined) return undefined;
  const cause = Audit.parseCause(JSON.parse(row.cause));
  if (cause === null) throw new Error("removal: a cause it can't read");
  return { step: row.step, cause };
}

function insertRemoval(
  sql: SqlStorage,
  accountId: number,
  step: Removal.Step,
  cause: Audit.Cause,
  now: number,
): void {
  sql.exec(
    "INSERT INTO Removal (accountId, step, act, cause, startedAt) VALUES (?, ?, ?, ?, ?)",
    accountId,
    step,
    cause.act,
    JSON.stringify(cause),
    now,
  );
}

/** On to `to`, if it's still at `from`: whichever of two runs of one step ends first moves it. */
function advanceRemoval(
  sql: SqlStorage,
  accountId: number,
  from: Removal.Step,
  to: Removal.Step,
): void {
  sql.exec(
    "UPDATE Removal SET step = ? WHERE accountId = ? AND step = ?",
    to,
    accountId,
    from,
  );
}

function deleteRemoval(sql: SqlStorage, accountId: number): void {
  sql.exec("DELETE FROM Removal WHERE accountId = ?", accountId);
}

/** Whether it holds a session or a token, live or ended. */
function selectHoldsCredential(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec("SELECT 1 FROM Token WHERE accountId = ? LIMIT 1", accountId)
      .toArray().length > 0
  );
}

export {
  removalMigrations as migrations,
  selectRemoval as select,
  insertRemoval as insert,
  advanceRemoval as advance,
  deleteRemoval as remove,
  selectHoldsCredential as holdsCredential,
};
