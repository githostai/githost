// The askers' DO SQL (migrations/goal-asker), at an agent's own object: the other agents that wrote to it by name, and
// when, until they're told that it stopped (asker-ops.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import askers0001 from "../../migrations/goal-asker/0001-askers.sql";

/** The askers' migrations, spread into the Domain's list. Append only. */
const askerMigrations: readonly Migration[] = [
  { aspect: "goal-asker", version: 1, name: "askers", sql: askers0001 },
];

/** An agent that wrote to this one, and when it last did. */
interface Asker {
  readonly by: number;
  readonly at: number;
}

/** The most kept: the newest. Each is a message to send as this agent stops. */
const MOST = 10;

/** Keep those that wrote, each at its newest. Call it in a transaction. */
function note(
  sql: SqlStorage,
  accountId: number,
  askers: readonly Asker[],
): void {
  if (askers.length === 0) return;
  sql
    .exec(
      "INSERT INTO GoalAsker (accountId, by, at) " +
        "SELECT ?1, value ->> '$.by', value ->> '$.at' FROM json_each(?2) WHERE true " +
        "ON CONFLICT (accountId, by) DO UPDATE SET at = excluded.at WHERE excluded.at > GoalAsker.at RETURNING by",
      accountId,
      JSON.stringify(askers.map(({ by, at }) => ({ by, at }))),
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM GoalAsker WHERE accountId = ?1 AND by NOT IN " +
        "(SELECT by FROM GoalAsker WHERE accountId = ?1 ORDER BY at DESC LIMIT ?2) RETURNING by",
      accountId,
      MOST,
    )
    .toArray();
}

/** Whether any is kept: one row read. */
const some = (sql: SqlStorage, accountId: number): boolean =>
  sql
    .exec("SELECT by FROM GoalAsker WHERE accountId = ? LIMIT 1", accountId)
    .toArray().length > 0;

/** All of them, taken out: whoever takes them tells them. */
const take = (sql: SqlStorage, accountId: number): readonly Asker[] =>
  sql
    .exec<{ by: number; at: number }>(
      "DELETE FROM GoalAsker WHERE accountId = ? RETURNING by, at",
      accountId,
    )
    .toArray();

export type { Asker as Val };
export { askerMigrations as migrations, MOST, note, some, take };
