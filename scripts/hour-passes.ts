// An hour that passes in a walk's githost without the wait: put into what's stored, with githost stopped (look.ts whileDown).
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const HOUR_AND_ONE = 61 * 60_000;

/** Every open pull request with one of `titles` has waited for an hour and a minute more. How many rows that was. */
export function hourPasses(state: string, titles: readonly string[]): number {
  let moved = 0;
  const all = JSON.stringify(titles);
  for (const name of readdirSync(state, {
    recursive: true,
    encoding: "utf8",
  })) {
    if (!name.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(state, name));
    try {
      const holds = (table: string, column: string): boolean =>
        db
          .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?")
          .get(table, column) !== undefined;
      // Home's own list of what waits for whom (a repository has a table by that name too, of what reviewers said).
      if (holds("reviews", "waiting_since"))
        moved += Number(
          db
            .prepare(
              "UPDATE reviews SET waiting_since = waiting_since - ?1, updated_at = updated_at - ?1 WHERE title IN (SELECT value FROM json_each(?2)) AND state = 'open'",
            )
            .run(HOUR_AND_ONE, all).changes,
        );
      // The change itself, in its repository, which its page reads.
      if (holds("issues", "title") && holds("issues", "updated_at"))
        moved += Number(
          db
            .prepare(
              "UPDATE issues SET updated_at = updated_at - ?1 WHERE title IN (SELECT value FROM json_each(?2))",
            )
            .run(HOUR_AND_ONE, all).changes,
        );
    } finally {
      db.close();
    }
  }
  return moved;
}
