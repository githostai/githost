// Steps that must not be lost and are stuck, as the objects they wait in last said (githost/githost#854).
// A queue is inside its own Durable Object, and nobody can ask every object, so each one that has a step
// failing for half an hour says so here (lib queue-ops.ts drain), and whoever runs the instance reads
// one table. While nothing is stuck nobody writes here.
import { reads, write } from "./d1.ts";
import type { D1Like, Query } from "./d1.ts";
import { DIRECTORY_MIGRATIONS } from "./schema.ts";

/** What kind of object a step is stuck in. */
export type StuckIn =
  | "account"
  | "tenant"
  | "inbox"
  | "repository"
  | "project"
  | "computers";

/** The object that says it: its own Durable Object id, and how it's shown. */
export interface StuckObject {
  readonly object: string;
  readonly kind: StuckIn;
  /** The account's, the repository's or the Project's number: a Project's own id, not its owner's count. */
  readonly number: number;
}

/** One kind of step that's stuck in it. */
export interface StuckStep {
  readonly type: string;
  /** What it may mean to people: one of lib queue.ts's IF_STUCK. */
  readonly means: string;
  /** When it first failed. */
  readonly since: number;
  /** Until when it counts, unless it's said again. */
  readonly until: number;
}

/** A statement whose rows are `T`. */
const statement = <T>(q: Query<T>): Query<T> => q;

/** The subrequests one telling makes: what a drain's alarm keeps for it. */
export const TELL_STUCK_COST = 1;

/**
 * Keep `steps` as everything `from` has stuck, in place of what it said before: none, once nothing is. One it
 * says again keeps the earliest it was said to fail, since a queue's message put back on its queue begins its
 * time anew. Rows that no longer count go too, whoever said them. One batch.
 */
export async function tellStuck(
  directory: D1Like,
  from: StuckObject,
  steps: readonly StuckStep[],
  now: number,
): Promise<void> {
  const said = JSON.stringify(steps);
  await write({ reads: reads(directory), expected: DIRECTORY_MIGRATIONS }, [
    statement<never[]>({
      sql: "DELETE FROM stuck_steps WHERE until_at <= ?",
      params: [now],
    }),
    statement<never[]>({
      sql:
        "DELETE FROM stuck_steps WHERE object = ? " +
        "AND step NOT IN (SELECT value ->> 'type' FROM json_each(?))",
      params: [from.object, said],
    }),
    ...(steps.length === 0
      ? []
      : [
          statement<never[]>({
            sql:
              "INSERT INTO stuck_steps (object, step, means, kind, number, since, until_at) " +
              "SELECT ?1, value ->> 'type', value ->> 'means', ?2, ?3, value ->> 'since', value ->> 'until' " +
              "FROM json_each(?4) WHERE true " +
              "ON CONFLICT (object, step) DO UPDATE SET since = min(since, excluded.since), " +
              "means = excluded.means, until_at = excluded.until_at",
            params: [from.object, from.kind, from.number, said],
          }),
        ]),
  ]);
}

/** One step that's stuck, as it's read. */
export interface StuckRow {
  readonly step: string;
  readonly means: string;
  readonly kind: StuckIn;
  readonly number: number;
  readonly since: number;
}

/** At most this many are read: past it, what's wrong is one thing in many objects. */
export const STUCK_MAX = 200;

/** What the steps stuck at `now` may mean, each once. */
export function stuckMeansQuery(now: number): Query<{ means: string }[]> {
  return {
    sql: "SELECT DISTINCT means FROM stuck_steps WHERE until_at > ?",
    params: [now],
  };
}

/** What's stuck at `now`, the longest first, at most STUCK_MAX. */
export function stuckQuery(now: number): Query<StuckRow[]> {
  return {
    sql:
      "SELECT step, means, kind, number, since FROM stuck_steps WHERE until_at > ? " +
      "ORDER BY since, object, step LIMIT ?",
    params: [now, STUCK_MAX],
  };
}
