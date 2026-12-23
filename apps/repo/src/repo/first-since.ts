// Where a time falls in a table whose ids are given out as its rows are made.

import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "./repo.ts";

/** The tables this reads, and each one's id: its primary key, given out in the order rows are made. */
const IDS = {
  ci_runs: "run_id",
  issue_comments: "comment_id",
  review_comments: "comment_id",
} as const;

/** One past the table's newest id; 1 when it's empty. */
function pastLast(sql: SqlStorage, table: keyof typeof IDS): number {
  return sql
    .exec<{ n: number }>(
      `SELECT COALESCE(MAX(${IDS[table]}), 0) + 1 AS n FROM ${table}`,
    )
    .one().n;
}

/**
 * The first id made at or after `at` (one past the newest when none was). A time is a place in the key,
 * found by halving it: a seek for each halving, about 20 for a million rows.
 */
function firstSince(
  sql: SqlStorage,
  table: keyof typeof IDS,
  at: Repo.Millis,
): number {
  const id = IDS[table];
  let low = 1;
  let high = pastLast(sql, table);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const next = sql
      .exec<{ id: number; createdAt: number }>(
        `SELECT ${id} AS id, created_at AS createdAt FROM ${table} WHERE ${id} >= ? ORDER BY ${id} LIMIT 1`,
        mid,
      )
      .toArray()[0];
    if (next === undefined || next.createdAt >= at) high = mid;
    else low = next.id + 1;
  }
  return low;
}

export { firstSince, pastLast };
