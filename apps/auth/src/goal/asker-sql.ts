// The askers' DO SQL (migrations/goal-asker), at an agent's own object: the other agents that wrote to it by name, and
// when, until they're told that it stopped (asker-ops.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import askers0001 from "../../migrations/goal-asker/0001-askers.sql";
import waits0002 from "../../migrations/goal-asker/0002-waits.sql";

/** The askers' migrations, spread into the Domain's list. Append only. */
const askerMigrations: readonly Migration[] = [
  { aspect: "goal-asker", version: 1, name: "askers", sql: askers0001 },
  { aspect: "goal-asker", version: 2, name: "waits", sql: waits0002 },
];

/** An agent that wrote to this one, and when it last did. */
interface Asker {
  readonly by: number;
  readonly at: number;
  /** Nothing it wrote since it was last told needs it woken: it only named this one. */
  readonly waits: boolean;
}

type AskerRow = {
  readonly by: number;
  readonly at: number;
  readonly waits: number;
};

const valOf = ({ by, at, waits }: AskerRow): Asker => ({
  by,
  at,
  waits: waits === 1,
});

/** The most kept: those that need waking first, and the newest of each. Each is a message to send as this agent stops. */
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
      .exec<AskerRow>(
        "SELECT by, at, waits FROM GoalAsker WHERE accountId = ?",
        accountId,
      )
      .toArray()
      .map((r) => [r.by, valOf(r)]),
  );
  const all = new Map(kept);
  for (const a of askers) {
    const was = all.get(a.by);
    all.set(a.by, {
      by: a.by,
      at: Math.max(a.at, was?.at ?? 0),
      waits: a.waits && was?.waits !== false,
    });
  }
  const newest = [...all.values()]
    .toSorted((a, b) => (a.waits === b.waits ? b.at - a.at : a.waits ? 1 : -1))
    .slice(0, MOST);
  const stay = new Set(newest.map(({ by }) => by));
  const gone = [...kept.keys()].filter((by) => !stay.has(by));
  if (gone.length > 0)
    sql
      .exec(
        "DELETE FROM GoalAsker WHERE accountId = ? AND by IN (SELECT value FROM json_each(?)) RETURNING by",
        accountId,
        JSON.stringify(gone),
      )
      .toArray();
  const wrote = newest.filter(({ by, at, waits }) => {
    const was = kept.get(by);
    return was?.at !== at || was.waits !== waits;
  });
  if (wrote.length === 0) return;
  sql
    .exec(
      "INSERT INTO GoalAsker (accountId, by, at, waits) " +
        "SELECT ?1, value ->> '$.by', value ->> '$.at', value ->> '$.waits' FROM json_each(?2) WHERE true " +
        "ON CONFLICT (accountId, by) DO UPDATE SET at = excluded.at, waits = excluded.waits RETURNING by",
      accountId,
      JSON.stringify(wrote),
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
    .exec<AskerRow>(
      "DELETE FROM GoalAsker WHERE accountId = ? RETURNING by, at, waits",
      accountId,
    )
    .toArray()
    .map(valOf);

export type { Asker as Val };
export { askerMigrations as migrations, MOST, note, some, take };
