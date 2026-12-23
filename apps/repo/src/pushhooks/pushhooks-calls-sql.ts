// The runs of hooks that may call out, while they go, and what each hook's calls have used of the API
// (migrations/pushhooks 0013). Apart from pushhooks-sql.ts because can() reads it on a mod's call.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Acts from "../acts/acts.ts";
import type { ModsPermissions } from "@githost/hooks/types";
import type { Use } from "../repo/token-rate.ts";

/** A run that may call out, as it begins. */
interface CallsDef {
  readonly run: number;
  readonly hook: string;
  /** The act that landed the register.ts that runs. */
  readonly landing: Acts.Id;
  /** The act that set it off; null: a schedule did. */
  readonly cause: Acts.Id | null;
  /** The first line of whatever it writes (pushhooks-about.ts modLine). */
  readonly line: string;
}

/** The run as it goes: the try, and whether it asked for anything but a read. */
interface CallsVal extends CallsDef {
  readonly attempt: number;
  readonly wrote: boolean;
  /** A trial (pushhooks-try.ts): what the file being tried says its mods may do. Null: a run. */
  readonly trial: ModsPermissions | null;
}

/** How long a run's row may outlive its last try: longer than its tries take, so only a dead one's goes. */
const STALE_MS = 24 * 3600_000;
/** The most dead runs' rows one run drops as it begins: more than the one it writes. */
const STALE_DROPPED = 4;
/** Where trials' ids start: past any count of runs. */
const TRIALS_FROM = 2 ** 52;

/**
 * Begin a run, or its next try, which ends the one before: the attempt. Drops rows of runs that ended
 * without dropping theirs, never one still running, whose row says whether it may be tried again.
 */
function beginCalls(sql: SqlStorage, d: CallsDef, now: number): number {
  sql.exec(
    `DELETE FROM push_hook_calls WHERE run IN (SELECT c.run FROM push_hook_calls c
       WHERE c.at <= ? AND c.run <> ?
         AND NOT EXISTS (SELECT 1 FROM push_hook_runs r WHERE r.seq = c.run AND r.outcome = 'running')
       LIMIT ?)`,
    now - STALE_MS,
    d.run,
    STALE_DROPPED,
  );
  return sql
    .exec<{ attempt: number }>(
      `INSERT INTO push_hook_calls (run, at, attempt, hook, landing, cause, line) VALUES (?, ?, 1, ?, ?, ?, ?)
       ON CONFLICT (run) DO UPDATE SET at = excluded.at, attempt = attempt + 1, hook = excluded.hook,
         landing = excluded.landing, cause = excluded.cause, line = excluded.line
       RETURNING attempt`,
      d.run,
      now,
      d.hook,
      d.landing,
      d.cause,
      d.line,
    )
    .one().attempt;
}

/**
 * Begin a trial's hook, which calls as a run does until `end`: the id its seal names. No run's: those count
 * up from 1, and these are drawn from far above them, so a seal kept from one trial never names another.
 */
function beginTrial(
  sql: SqlStorage,
  d: Omit<CallsDef, "run">,
  permissions: ModsPermissions,
  now: number,
): number {
  const [n = 0] = crypto.getRandomValues(new Uint32Array(1));
  const run = TRIALS_FROM + n;
  beginCalls(sql, { ...d, run }, now);
  sql.exec(
    "UPDATE push_hook_calls SET trial = ? WHERE run = ?",
    JSON.stringify(permissions),
    run,
  );
  return run;
}

/** The run if it's going at `attempt`; undefined: it ended, or another try took its place. */
function selectCalls(
  sql: SqlStorage,
  run: number,
  attempt: number,
): CallsVal | undefined {
  const row = sql
    .exec<{
      run: number;
      attempt: number;
      hook: string;
      landing: number;
      cause: number | null;
      line: string;
      wrote: number;
      trial: string | null;
    }>(
      "SELECT run, attempt, hook, landing, cause, line, wrote, trial FROM push_hook_calls WHERE run = ? AND attempt = ?",
      run,
      attempt,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        ...row,
        wrote: row.wrote === 1,
        // Written only by beginTrial, from a typed value.
        trial:
          row.trial === null
            ? null
            : (JSON.parse(row.trial) as ModsPermissions),
      };
}

/** The run's last try, whichever it was; undefined: it hasn't begun, or has ended. */
function selectTry(
  sql: SqlStorage,
  run: number,
): { readonly at: number; readonly wrote: boolean } | undefined {
  const row = sql
    .exec<{ at: number; wrote: number }>(
      "SELECT at, wrote FROM push_hook_calls WHERE run = ?",
      run,
    )
    .toArray()[0];
  return row === undefined ? undefined : { at: row.at, wrote: row.wrote === 1 };
}

/** How many runs, or trials, began after `at` and haven't ended. */
function countSince(sql: SqlStorage, at: number, trials = false): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM push_hook_calls WHERE at > ? AND (trial IS NOT NULL) = ?",
      at,
      trials ? 1 : 0,
    )
    .one().n;
}

/** The run asked for something that isn't a read. */
function markWrote(sql: SqlStorage, run: number): void {
  sql.exec(
    "UPDATE push_hook_calls SET wrote = 1 WHERE run = ? AND wrote = 0",
    run,
  );
}

/** The run ended: nothing calls as it from here on. */
function endCalls(sql: SqlStorage, run: number): void {
  sql.exec("DELETE FROM push_hook_calls WHERE run = ?", run);
}

/** The most ended hours one charge drops: more than the one it writes, so they never pile up. */
const ENDED_DROPPED = 4;

/** What `hook`'s calls have used. Mods don't reach GraphQL, so its count is always 0. */
function selectRate(sql: SqlStorage, hook: string): Use | undefined {
  return sql
    .exec<{ [K in keyof Use]: number }>(
      `SELECT reset, core, 0 AS graphql, writes, minute_reset AS minuteReset, minute_writes AS minuteWrites
       FROM push_hook_rates WHERE hook = ?`,
      hook,
    )
    .toArray()[0];
}

function writeRate(sql: SqlStorage, hook: string, u: Use, nowS: number): void {
  sql.exec(
    "DELETE FROM push_hook_rates WHERE hook IN (SELECT hook FROM push_hook_rates WHERE reset <= ? LIMIT ?)",
    nowS,
    ENDED_DROPPED,
  );
  sql.exec(
    `INSERT OR REPLACE INTO push_hook_rates (hook, reset, core, writes, minute_reset, minute_writes)
     VALUES (?, ?, ?, ?, ?, ?)`,
    hook,
    u.reset,
    u.core,
    u.writes,
    u.minuteReset,
    u.minuteWrites,
  );
}

export type { CallsDef as Def, CallsVal as Val };
export {
  beginCalls as begin,
  beginTrial,
  countSince,
  endCalls as end,
  markWrote,
  selectCalls as select,
  selectRate,
  selectTry,
  writeRate,
};
