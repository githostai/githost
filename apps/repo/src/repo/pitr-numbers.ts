// No number this repository gave out before a point-in-time recovery is given again after it
// (githost/githost#779). Its counters went back with its storage, but whoever was given a number since still
// has it: an inbox drops a notice under an event's number it has heard, a runner a job's, a Project takes a
// new issue for the old one by its number.
//
// This raises every AUTOINCREMENT table, so a new one needs nothing here. A number kept any other way (a
// `max(x) + 1`, or a column of its own) isn't covered: if anything outside the repository keeps it, raise it
// here by hand. Known, and left: a workflow's run_number and a protection rule's number, which nothing
// outside goes by.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CountersSql from "@githost/lib/counters-sql";

/**
 * Raised past the recovery's epoch, a time in ms later than any number they had: these are written most, and
 * by whatever runs between the last look at the counters and the recovery itself.
 */
const PAST_EPOCH: ReadonlySet<string> = new Set([
  "audit_log",
  "repo_events",
  "watch_pending",
]);

/** People read these one after another, so a gap is kept small. */
const READ_BY_PEOPLE: ReadonlySet<string> = new Set([
  "issue_numbers",
  "milestones",
]);

/** Nothing outside the repository has their numbers, and what reads them counts rows by the numbers' ends. */
const OWN: ReadonlySet<string> = new Set(["ref_log", "pack_roots_changed"]);

/** Kept to so many below the last number (PushHooks.RUNS_MAX), so a wide leap would drop what's kept. */
const KEPT_BY_NUMBER: ReadonlySet<string> = new Set(["push_hook_runs"]);

/** Past where a counter had got: what may have been given between that look and the recovery. */
const MARGIN = 1_000;
const MARGIN_READ = 10;
/**
 * Where nobody can say how far a counter had got. Not the epoch: GitHub's GraphQL gives most of these as an
 * Int, 2^31 at most.
 */
const UNKNOWN = 1_000_000;

/**
 * Each counter goes on from past what it had given. `were`: the counters just before the recovery; null
 * where the storage couldn't say. Then the numbers people read may be given again, since a leap would show,
 * and whoever made the recovery is told so (api's admin-pitr.ts). In the caller's transaction, before it
 * writes anything.
 */
function passAll(
  sql: SqlStorage,
  were: CountersSql.Counters | null,
  epoch: number,
): void {
  const now = CountersSql.select(sql);
  for (const table of CountersSql.counted(sql)) {
    if (OWN.has(table)) continue;
    const had = now[table] ?? 0;
    const past = PAST_EPOCH.has(table)
      ? epoch
      : were === null
        ? READ_BY_PEOPLE.has(table)
          ? had
          : had + (KEPT_BY_NUMBER.has(table) ? MARGIN : UNKNOWN)
        : Math.max(had, were[table] ?? 0) +
          (READ_BY_PEOPLE.has(table) ? MARGIN_READ : MARGIN);
    CountersSql.numberPast(sql, table, past);
  }
}

export { passAll };
