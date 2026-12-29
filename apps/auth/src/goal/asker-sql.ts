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

/**
 * Keep those that wrote, each at its newest, and let go of all but the newest MOST. What's kept is read first, so
 * only what changes is written, and nothing is sorted in SQL. Call it in a transaction.
 */
function note(
  sql: SqlStorage,
  accountId: number,
  askers: readonly Asker[],
): void {
  if (askers.length === 0) return;
  const kept = new Map(
    sql
      .exec<{ by: number; at: number }>(
        "SELECT by, at FROM GoalAsker WHERE accountId = ?",
        accountId,
      )
      .toArray()
      .map(({ by, at }) => [by, at]),
  );
  const all = new Map(kept);
  for (const { by, at } of askers) all.set(by, Math.max(at, all.get(by) ?? 0));
  const newest = [...all].toSorted((a, b) => b[1] - a[1]).slice(0, MOST);
  const stay = new Set(newest.map(([by]) => by));
  const gone = [...kept.keys()].filter((by) => !stay.has(by));
  if (gone.length > 0)
    sql
      .exec(
        "DELETE FROM GoalAsker WHERE accountId = ? AND by IN (SELECT value FROM json_each(?)) RETURNING by",
        accountId,
        JSON.stringify(gone),
      )
      .toArray();
  const wrote = newest.filter(([by, at]) => kept.get(by) !== at);
  if (wrote.length === 0) return;
  sql
    .exec(
      "INSERT INTO GoalAsker (accountId, by, at) " +
        "SELECT ?1, value ->> '$.by', value ->> '$.at' FROM json_each(?2) WHERE true " +
        "ON CONFLICT (accountId, by) DO UPDATE SET at = excluded.at RETURNING by",
      accountId,
      JSON.stringify(wrote.map(([by, at]) => ({ by, at }))),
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
