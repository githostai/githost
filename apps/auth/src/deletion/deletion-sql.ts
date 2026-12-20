// The deletion aspect's DO SQL: OrgDeletion, one row while an organization is deleted. Every statement
// is by the account's key.

import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/deletion/0001-tables.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Deletion from "./deletion.ts";

/** The deletion aspect's migrations, spread into the Domain's list. Append only. */
const deletionMigrations: readonly Migration[] = [
  { aspect: "deletion", version: 1, name: "tables", sql: migration0001 },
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

export {
  deletionMigrations as migrations,
  selectMark,
  insertMark,
  deleteMark,
};
