// A deleted fork's adoption finds each next pull request in about the same rows however many the fork
// had here (pulls_gone_head): before, every step read each of them, so a whole adoption grew with
// the square of their number (#220).
import { expect, it } from "vitest";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import { withCollab } from "./fixtures/collab-world.ts";

const FORK = 77;
const A = "a".repeat(40);

/** Rows read to find the pull after the middle one, with `n` of the fork's pulls gone and `n` still there. */
async function rowsToNext(
  n: number,
): Promise<{ read: number; next: number | undefined }> {
  return await withCollab((access) => {
    const { sql } = access.context;
    sql.exec(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${String(2 * n)}) ` +
        "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, head_gone_at, base_ref, base_oid, act) " +
        "SELECT i, 'b' || i, ?1, ?2, CASE WHEN i % 2 = 0 THEN 1 END, 'main', ?1, 1 FROM k",
      A,
      FORK,
    );
    const cursor = sql.exec<{ number: number }>(
      "SELECT number FROM pulls WHERE head_repo_id = ? AND head_gone_at IS NOT NULL " +
        "AND let_go_at IS NULL AND number > ? ORDER BY number LIMIT 1",
      FORK,
      n,
    );
    const next = cursor.toArray()[0]?.number;
    // The statement selectGoneHeadedIn runs, and what it answers.
    expect(PullsSql.selectGoneHeadedIn(sql, FORK, n)).toBe(next);
    return Promise.resolve({ read: cursor.rowsRead, next });
  });
}

it("forks/adopt: the next gone head is found in the same rows with 10 or 1,000 of the fork's pull requests", async () => {
  const small = await rowsToNext(10);
  const large = await rowsToNext(1_000);
  expect(small.next).toBe(12);
  expect(large.next).toBe(1_002);
  expect(large.read).toBe(small.read);
  expect(small.read).toBeLessThanOrEqual(2);
});
