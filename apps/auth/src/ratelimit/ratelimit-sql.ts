// The ratelimit aspect's DO SQL: RateCap, the caps an owner or a site administrator set, read once a
// wake. The buckets, leases and the secondary limit's hour of writes are memory (ratelimit-memory.ts).

import type { SqlStorage } from "@cloudflare/workers-types";
import migration0003 from "../../migrations/ratelimit/0003-tables.sql";
import migration0004 from "../../migrations/ratelimit/0004-pages.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as RateLimit from "@githost/lib/ratelimit";

/** The ratelimit aspect's migrations, spread into the Domain's list. Append only. */
const rateLimitMigrations: readonly Migration[] = [
  { aspect: "ratelimit", version: 3, name: "tables", sql: migration0003 },
  { aspect: "ratelimit", version: 4, name: "pages", sql: migration0004 },
];

const CAP_COLUMNS =
  "accountId, core, graphql, web, writesPerMinute, writesPerHour";

function selectRateCap(
  sql: SqlStorage,
  accountId: number,
): RateLimit.CapVal | undefined {
  return sql
    .exec<RateLimit.CapVal>(
      "SELECT " + CAP_COLUMNS + " FROM RateCap WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

function upsertRateCap(
  sql: SqlStorage,
  cap: RateLimit.CapVal,
): RateLimit.CapVal {
  return sql
    .exec<RateLimit.CapVal>(
      "INSERT INTO RateCap (" +
        CAP_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET " +
        "core = excluded.core, graphql = excluded.graphql, web = excluded.web, " +
        "writesPerMinute = excluded.writesPerMinute, writesPerHour = excluded.writesPerHour " +
        "RETURNING " +
        CAP_COLUMNS,
      cap.accountId,
      cap.core,
      cap.graphql,
      cap.web,
      cap.writesPerMinute,
      cap.writesPerHour,
    )
    .one();
}

/** Clear the caps (back to the defaults). */
function deleteRateCap(
  sql: SqlStorage,
  accountId: number,
): RateLimit.CapVal | undefined {
  return sql
    .exec<RateLimit.CapVal>(
      "DELETE FROM RateCap WHERE accountId = ? RETURNING " + CAP_COLUMNS,
      accountId,
    )
    .toArray()[0];
}

export {
  rateLimitMigrations as migrations,
  selectRateCap as selectCap,
  upsertRateCap as upsertCap,
  deleteRateCap as deleteCap,
};
