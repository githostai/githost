// The org-codespaces aspect's tables (migrations/org-codespaces/), and the only code that reads or
// writes them. Every write runs in an audited act: their triggers write the audit log's entries.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/org-codespaces/0001-access.sql";
import migration0002 from "../../../migrations/org-codespaces/0002-list.sql";
import migration0003 from "../../../migrations/org-codespaces/0003-access-ended.sql";
import migration0004 from "../../../migrations/org-codespaces/0004-access-back.sql";
import * as OrgCodespaces from "./org-codespaces.ts";

const migrations: readonly Migration[] = [
  { aspect: "org-codespaces", version: 1, name: "access", sql: migration0001 },
  { aspect: "org-codespaces", version: 2, name: "list", sql: migration0002 },
  {
    aspect: "org-codespaces",
    version: 3,
    name: "access-ended",
    sql: migration0003,
  },
  {
    aspect: "org-codespaces",
    version: 4,
    name: "access-back",
    sql: migration0004,
  },
];

function selectVisibility(sql: SqlStorage): OrgCodespaces.Visibility {
  const row = sql
    .exec<{ visibility: string }>("SELECT visibility FROM codespaces_access")
    .toArray()[0];
  if (row === undefined) return OrgCodespaces.DEFAULT_VISIBILITY;
  // The column's CHECK holds it to these; anything else is a fault, never "everyone".
  if (!OrgCodespaces.isVisibility(row.visibility))
    throw new Error("codespaces_access: visibility " + row.visibility);
  return row.visibility;
}

function putVisibility(
  sql: SqlStorage,
  visibility: OrgCodespaces.Visibility,
): void {
  sql.exec(
    "INSERT INTO codespaces_access (one, visibility) VALUES (1, ?) " +
      "ON CONFLICT (one) DO UPDATE SET visibility = excluded.visibility " +
      "WHERE visibility <> excluded.visibility",
    visibility,
  );
}

function isChosen(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec("SELECT 1 FROM codespaces_users WHERE account_id = ?", accountId)
      .toArray().length > 0
  );
}

/** Up to `limit` of those chosen past `after`, by account id. */
function selectChosen(
  sql: SqlStorage,
  after: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ id: number }>(
      "SELECT account_id AS id FROM codespaces_users WHERE account_id > ? ORDER BY account_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** How many are chosen: at most MAX_CHOSEN rows. */
function countChosen(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM codespaces_users")
    .one().n;
}

function choose(sql: SqlStorage, accountIds: readonly number[]): void {
  sql.exec(
    "INSERT INTO codespaces_users (account_id) SELECT value FROM json_each(?) WHERE TRUE ON CONFLICT DO NOTHING",
    JSON.stringify(accountIds),
  );
}

function unchoose(sql: SqlStorage, accountIds: readonly number[]): void {
  sql.exec(
    "DELETE FROM codespaces_users WHERE account_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(accountIds),
  );
}

/** Which of these are members here, or have a role on a repository here (reach's `logins`). */
function selectHere(
  sql: SqlStorage,
  accountIds: readonly number[],
): ReadonlySet<number> {
  return new Set(
    sql
      .exec<{ id: number }>(
        "SELECT account_id AS id FROM logins WHERE account_id IN (SELECT value FROM json_each(?))",
        JSON.stringify(accountIds),
      )
      .toArray()
      .map((r) => r.id),
  );
}

export {
  choose,
  countChosen,
  isChosen,
  migrations,
  putVisibility,
  selectChosen,
  selectHere,
  selectVisibility,
  unchoose,
};
