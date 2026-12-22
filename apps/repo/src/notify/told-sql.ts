// The accounts whose Inboxes this repository has written to (inboxes_told): what must reach every copy of
// a deleted issue's words goes to each of them. A row is written once for an account, and stays.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/inboxes-told/0001-told.sql";

const toldMigrations: readonly Migration[] = [
  { aspect: "inboxes-told", version: 1, name: "told", sql: migration0001 },
];

/**
 * These accounts' Inboxes are being written to (a row read each; written the first time only). The ids are
 * numbers of ours, listed in the statement itself: read out of a JSON argument, each would cost another.
 */
function add(sql: SqlStorage, accounts: readonly number[]): void {
  if (accounts.length === 0) return;
  sql.exec(
    "INSERT OR IGNORE INTO inboxes_told (account_id) VALUES " +
      [...new Set(accounts)].map((id) => "(" + String(id) + ")").join(", "),
  );
}

/** Up to `limit` of them past account `after`, in order. */
function page(sql: SqlStorage, after: number, limit: number): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT account_id AS accountId FROM inboxes_told WHERE account_id > ? ORDER BY account_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

export { add, page, toldMigrations as migrations };
