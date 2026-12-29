// The ci aspect's dispatches (migrations/ci). Only this module writes them. Every
// read is a primary-key lookup or one range of ci_dispatches_due, bounded by its LIMIT.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Dispatch from "./ci-dispatch.ts";

/** A recorded error's most characters. */
const MAX_ERROR = 500;

const COLUMNS =
  "dispatch_id AS dispatchId, event_id AS eventId, body, actor_id AS actorId, " +
  "actor_owner_id AS actorOwnerId, act, state, tries, " +
  "next_at AS nextAt, sent_at AS sentAt, error, created_at AS createdAt";

function fromDispatchRow(r: Dispatch.Row): Dispatch.Val {
  return {
    ...r,
    body: JSON.parse(r.body) as Dispatch.Body,
  };
}

/** Where the merge queue keeps its groups' refs: a dispatch there runs for a group. */
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";

function isGroupRef(ref: string): boolean {
  return ref.startsWith(QUEUE_REFS);
}

/** The dispatches made for the group at `ref` that aren't over: one index range, the group's own. */
function selectGroup(sql: SqlStorage, ref: string): Dispatch.Val[] {
  return sql
    .exec<Dispatch.Row>(
      "SELECT " +
        COLUMNS +
        " FROM ci_dispatches WHERE group_ref = ? AND state IN ('pending', 'sent')",
      ref,
    )
    .toArray()
    .map(fromDispatchRow);
}

/**
 * Insert a pending dispatch, due at `due`. An event recorded twice makes one: the second insert of
 * an `eventId` writes nothing, and the answer is false.
 */
function insertDispatch(
  sql: SqlStorage,
  d: Dispatch.Def,
  due: number,
  now: number,
): boolean {
  return (
    sql.exec(
      "INSERT INTO ci_dispatches (dispatch_id, event_id, body, actor_id, actor_owner_id, act, rerun_of, group_ref, " +
        "state, tries, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?) " +
        "ON CONFLICT (event_id) DO NOTHING",
      d.dispatchId,
      d.eventId,
      JSON.stringify(d.body),
      d.actorId,
      d.actorOwnerId,
      d.act,
      d.body.rerun?.runId ?? null,
      isGroupRef(d.body.ref) ? d.body.ref : null,
      due,
      now,
    ).rowsWritten > 0
  );
}

function selectDispatch(
  sql: SqlStorage,
  ref: Dispatch.Ref,
): Dispatch.Val | undefined {
  const row = sql
    .exec<Dispatch.Row>(
      "SELECT " + COLUMNS + " FROM ci_dispatches WHERE dispatch_id = ?",
      ref.dispatchId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromDispatchRow(row);
}

/** At most `limit` pending dispatches due by `now`, the longest waiting first. */
function selectDue(
  sql: SqlStorage,
  now: number,
  limit: number,
): Dispatch.Val[] {
  return sql
    .exec<Dispatch.Row>(
      "SELECT " +
        COLUMNS +
        " FROM ci_dispatches WHERE state = 'pending' AND next_at <= ? ORDER BY next_at, rowid LIMIT ?",
      now,
      limit,
    )
    .toArray()
    .map(fromDispatchRow);
}

/** When the next pending dispatch is due, or null when none is pending. */
function selectNextDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ next: number | null }>(
      "SELECT MIN(next_at) AS next FROM ci_dispatches WHERE state = 'pending'",
    )
    .one().next;
}

/** Planned, and its runs registered. Only a pending dispatch moves. */
function markSent(sql: SqlStorage, ref: Dispatch.Ref, now: number): void {
  sql.exec(
    "UPDATE ci_dispatches SET state = 'sent', sent_at = ?, next_at = NULL, error = NULL " +
      "WHERE dispatch_id = ? AND state = 'pending'",
    now,
    ref.dispatchId,
  );
}

/**
 * The runs the dispatch registered that are still its to finish: at the attempt it registered (a
 * later attempt is another dispatch's) and not completed. A dispatch's registrations are its
 * workflows, a bounded few.
 */
function selectOpenRuns(sql: SqlStorage, ref: Dispatch.Ref): number[] {
  return sql
    .exec<{ runId: number }>(
      "SELECT g.run_id AS runId FROM ci_registrations g JOIN ci_runs r ON r.run_id = g.run_id AND r.attempt = g.attempt " +
        "WHERE g.dispatch_id = ? AND r.status != 'completed' ORDER BY g.run_id",
      ref.dispatchId,
    )
    .toArray()
    .map((r) => r.runId);
}

/** Not taken: try again at `nextAt`, the try counted and why kept. */
function markRetry(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  nextAt: number,
  error: string,
): void {
  sql.exec(
    "UPDATE ci_dispatches SET tries = tries + 1, next_at = ?, error = ? " +
      "WHERE dispatch_id = ? AND state = 'pending'",
    nextAt,
    error.slice(0, MAX_ERROR),
    ref.dispatchId,
  );
}

/**
 * Some of its workflows are registered and the rest wait for the next step. It's still pending, and
 * first in line: its next_at stays. A try that got this far starts the count of them again.
 */
function markPartly(sql: SqlStorage, ref: Dispatch.Ref): void {
  sql.exec(
    "UPDATE ci_dispatches SET tries = 0, error = NULL WHERE dispatch_id = ? AND state = 'pending'",
    ref.dispatchId,
  );
}

/** The workflows the dispatch has registered, by path: at most a commit's 100 files. */
function registeredPaths(
  sql: SqlStorage,
  ref: Dispatch.Ref,
): ReadonlySet<string> {
  return new Set(
    sql
      .exec<{ path: string }>(
        "SELECT workflow_path AS path FROM ci_registrations WHERE dispatch_id = ?",
        ref.dispatchId,
      )
      .toArray()
      .map((r) => r.path),
  );
}

/**
 * It ends early: `refused` (the payer is over its CI limit), `failed` (it couldn't be planned) or
 * `cancelled`. With runs registered it's `sent` however the rest ended, so they're found as any
 * dispatch's are (selectGroup), and `error` says what became of the rest.
 */
function markEnded(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  state: "refused" | "failed" | "cancelled",
  error: string,
): void {
  sql.exec(
    "UPDATE ci_dispatches SET state = CASE WHEN EXISTS (SELECT 1 FROM ci_registrations g " +
      "WHERE g.dispatch_id = ci_dispatches.dispatch_id) THEN 'sent' ELSE ? END, next_at = NULL, error = ? " +
      "WHERE dispatch_id = ? AND state = 'pending'",
    state,
    error.slice(0, MAX_ERROR),
    ref.dispatchId,
  );
}

function insertRegistration(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  workflowPath: string,
  runId: number,
  attempt: number,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ci_registrations (dispatch_id, workflow_path, run_id, attempt, created_at) VALUES (?, ?, ?, ?, ?)",
    ref.dispatchId,
    workflowPath,
    runId,
    attempt,
    now,
  );
}

/**
 * The dispatch whose work running job `jobId` is: undefined once the job completed, its run was
 * re-run past its attempt, or there's no such job, so a job's report claims end with the job. One
 * indexed read.
 */
function dispatchOfRunning(
  sql: SqlStorage,
  jobId: number,
): Dispatch.Ref | undefined {
  return sql
    .exec<{ dispatchId: string }>(
      "SELECT g.dispatch_id AS dispatchId FROM ci_checks c JOIN ci_runs r ON r.run_id = c.run_id " +
        "JOIN ci_registrations g ON g.run_id = c.run_id AND g.attempt = c.attempt " +
        "WHERE c.check_id = ? AND c.kind = 'job' AND c.attempt = r.attempt AND c.status != 'completed' " +
        "ORDER BY g.created_at LIMIT 1",
      jobId,
    )
    .toArray()[0];
}

/**
 * The run among `runIds` whose dispatch was made after `ref`'s, the newest if several: a seek for
 * each. Dispatches are never deleted, so their rowids are the order they were made in.
 */
function newerRun(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  runIds: readonly number[],
): number | undefined {
  if (runIds.length === 0) return undefined;
  return sql
    .exec<{ runId: number }>(
      "SELECT g.run_id AS runId FROM ci_registrations g JOIN ci_dispatches d ON d.dispatch_id = g.dispatch_id " +
        "WHERE g.run_id IN (SELECT value FROM json_each(?)) " +
        "AND d.rowid > (SELECT rowid FROM ci_dispatches WHERE dispatch_id = ?) ORDER BY d.rowid DESC LIMIT 1",
      JSON.stringify(runIds),
      ref.dispatchId,
    )
    .toArray()[0]?.runId;
}

/**
 * Issue `issue` is deleted for good: up to `limit` of the dispatches its events made lose its text and its
 * title. How many did.
 */
function forgetIssue(sql: SqlStorage, issue: number, limit: number): number {
  return sql
    .exec(
      "UPDATE ci_dispatches SET body = json_remove(body, '$.payload', '$.headTitle') WHERE dispatch_id IN (" +
        "SELECT dispatch_id FROM ci_dispatches WHERE json_extract(body, '$.payload.issue.number') = ? LIMIT ?) " +
        "RETURNING dispatch_id",
      issue,
      limit,
    )
    .toArray().length;
}

/** The dispatch that first registered run `runId`: its first registration's. */
function firstDispatchOf(
  sql: SqlStorage,
  runId: number,
): Dispatch.Val | undefined {
  const row = sql
    .exec<Dispatch.Row>(
      "SELECT " +
        COLUMNS +
        " FROM ci_dispatches WHERE dispatch_id = (SELECT dispatch_id FROM ci_registrations " +
        "WHERE run_id = ? ORDER BY created_at LIMIT 1)",
      runId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromDispatchRow(row);
}

/** Whether a schedule started `run`, or the first of the runs that led to it. */
function isScheduled(
  sql: SqlStorage,
  run: { readonly runId: number; readonly event: string },
): boolean {
  if (run.event !== "workflow_run") return run.event === "schedule";
  return firstDispatchOf(sql, run.runId)?.body.after?.scheduled === true;
}

/** The dispatch that registered attempt `attempt` of run `runId`: two index seeks. */
function selectRegistering(
  sql: SqlStorage,
  runId: number,
  attempt: number,
): Dispatch.Val | undefined {
  const row = sql
    .exec<Dispatch.Row>(
      "SELECT " +
        COLUMNS +
        " FROM ci_dispatches WHERE dispatch_id = (SELECT dispatch_id FROM ci_registrations " +
        "WHERE run_id = ? AND attempt = ? ORDER BY created_at LIMIT 1)",
      runId,
      attempt,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromDispatchRow(row);
}

/**
 * Run `runId`'s re-run dispatch that hasn't registered yet, made since the run's last registration
 * (pending, sent and not yet registered, or ended without registering: refused or failed), or
 * undefined. Two index seeks.
 */
function rerunWaiting(
  sql: SqlStorage,
  runId: number,
): Dispatch.Val | undefined {
  const row = sql
    .exec<Dispatch.Row>(
      "SELECT " +
        COLUMNS +
        " FROM ci_dispatches d WHERE rerun_of = ?1 AND state != 'cancelled' AND NOT EXISTS " +
        "(SELECT 1 FROM ci_registrations g WHERE g.dispatch_id = d.dispatch_id) " +
        // Only since the run's last registration: an older one that never started is history.
        "AND created_at >= COALESCE((SELECT MAX(created_at) FROM ci_registrations WHERE run_id = ?1), 0) " +
        "ORDER BY created_at DESC LIMIT 1",
      runId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromDispatchRow(row);
}

/**
 * Arm the one ci/dispatch for `due` unless one is armed for no later. True when the caller must
 * enqueue it: the mark and the message are written in the same transaction.
 */
function arm(sql: SqlStorage, due: number): boolean {
  const armed = selectArmed(sql);
  if (armed !== null && armed <= due) return false;
  sql.exec(
    "INSERT INTO ci_dispatch_armed (id, due) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET due = excluded.due",
    due,
  );
  return true;
}

/** When the armed ci/dispatch is due, or null when none is armed. */
function selectArmed(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ due: number }>("SELECT due FROM ci_dispatch_armed WHERE id = 1")
      .toArray()[0]?.due ?? null
  );
}

/** The queued ci/dispatch has started: the next one is armed afresh. */
function disarm(sql: SqlStorage): void {
  sql.exec("DELETE FROM ci_dispatch_armed WHERE id = 1");
}

/** The act that set attempt `attempt` of run `runId` going, by its registration; undefined when none is kept. */
function selectActOf(
  sql: SqlStorage,
  runId: number,
  attempt: number,
): number | undefined {
  return sql
    .exec<{ readonly act: number }>(
      "SELECT d.act AS act FROM ci_registrations g JOIN ci_dispatches d ON d.dispatch_id = g.dispatch_id " +
        "WHERE g.run_id = ? AND g.attempt = ?",
      runId,
      attempt,
    )
    .toArray()[0]?.act;
}

export {
  forgetIssue,
  selectActOf,
  isGroupRef,
  selectGroup,
  MAX_ERROR,
  insertDispatch as insert,
  selectDispatch as select,
  selectDue,
  selectNextDue,
  markSent,
  selectOpenRuns,
  markRetry,
  markPartly,
  registeredPaths,
  markEnded,
  arm,
  selectArmed,
  disarm,
  insertRegistration,
  dispatchOfRunning,
  newerRun,
  firstDispatchOf,
  isScheduled,
  selectRegistering,
  rerunWaiting,
};
