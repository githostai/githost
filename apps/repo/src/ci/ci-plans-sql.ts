// The ci aspect's plans (migrations/ci), and the queued messages that go on with
// them: ci/step for a run and ci/pump for the repository. Only this module writes the tables. Every
// read is by primary key, one run's jobs (at most 256), or the jobs in flight.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Plan from "@githost/engine/plan";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Plans from "./ci-plans.ts";

/** A recorded error's most characters. */
const MAX_ERROR = 500;
/**
 * How often hearing from a job is written down: it reports every 30 s, its log more. The pump ends a job
 * not heard from in 15 minutes by what's written, so one is given at least 10 minutes of silence.
 */
const SEEN_EVERY_MS = 5 * 60_000;

interface StepMessage {
  readonly type: "ci/step";
  readonly runId: number;
}
interface PumpMessage {
  readonly type: "ci/pump";
}

// ---- the messages ----

/** Queue run `runId`'s next step, in place of one waiting: it reads the run as it stands when it runs. */
function armStep(
  sql: SqlStorage,
  runId: number,
  due: number,
  failing?: true,
): void {
  QueueSql.replace<StepMessage>(
    sql,
    { type: "ci/step", runId },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due, failing },
  );
}

/**
 * Have run `runId` step by `due`, keeping a step that's due sooner: that one reads the run whole, and
 * asks for this again if it still waits.
 */
function ensureStep(sql: SqlStorage, runId: number, due: number): void {
  QueueSql.ensure<StepMessage>(
    sql,
    { type: "ci/step", runId },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

/** Queue the pump for `due`, unless it's queued for no later. */
function armPump(sql: SqlStorage, due: number, failing?: true): void {
  const armed = selectPumpDue(sql);
  if (armed !== null && armed <= due) return;
  sql.exec("UPDATE ci_pump SET due = ? WHERE id = 1", due);
  QueueSql.replace<PumpMessage>(
    sql,
    { type: "ci/pump" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due, failing },
  );
}

const selectPumpDue = (sql: SqlStorage): number | null =>
  sql.exec<{ due: number | null }>("SELECT due FROM ci_pump WHERE id = 1").one()
    .due;

/** The queued pump has started: the next is armed afresh. */
function disarmPump(sql: SqlStorage): void {
  sql.exec("UPDATE ci_pump SET due = NULL WHERE id = 1");
}

/** Whether the Tenant was last told of any job here. */
const selectTold = (sql: SqlStorage): boolean =>
  sql.exec<{ told: number }>("SELECT told FROM ci_pump WHERE id = 1").one()
    .told !== 0;

function setTold(sql: SqlStorage, told: boolean): void {
  sql.exec("UPDATE ci_pump SET told = ? WHERE id = 1", told ? 1 : 0);
}

// ---- a run's plan ----

type RunRow = {
  readonly runId: number;
  readonly attempt: number;
  readonly path: string;
  readonly source: string;
  readonly github: string;
  readonly inputs: string;
  readonly orgVars: string;
  readonly branch: string | null;
  readonly trusted: number;
  readonly held: number;
  readonly tries: number;
};

/** The run's plan, in place of its last attempt's. */
function putRun(sql: SqlStorage, r: Omit<Plans.Run, "tries">): void {
  sql.exec(
    "INSERT OR REPLACE INTO ci_plans (run_id, attempt, path, source, github, inputs, org_vars, branch, trusted, held) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    r.runId,
    r.attempt,
    r.path,
    r.source,
    JSON.stringify(r.github),
    JSON.stringify(r.inputs),
    JSON.stringify(r.orgVars),
    r.branch,
    r.trusted ? 1 : 0,
    r.held ? 1 : 0,
  );
}

function selectRun(sql: SqlStorage, runId: number): Plans.Run | undefined {
  const row = sql
    .exec<RunRow>(
      "SELECT run_id AS runId, attempt, path, source, github, inputs, org_vars AS orgVars, branch, trusted, held, tries " +
        "FROM ci_plans WHERE run_id = ?",
      runId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        ...row,
        github: JSON.parse(row.github) as Plan.JsonObject,
        inputs: JSON.parse(row.inputs) as Plan.Json,
        orgVars: JSON.parse(row.orgVars) as Plans.Run["orgVars"],
        trusted: row.trusted !== 0,
        held: row.held !== 0,
      };
}

/** Attempt `attempt` of the run as it was planned: with the repository's secrets or not, and its `github.ref`; undefined for one that never was. */
function selectTrust(
  sql: SqlStorage,
  runId: number,
  attempt: number,
): { readonly trusted: boolean; readonly ref: string } | undefined {
  const row = sql
    .exec<{ trusted: number; ref: string | null }>(
      "SELECT trusted, json_extract(github, '$.ref') AS ref FROM ci_plans WHERE run_id = ? AND attempt = ?",
      runId,
      attempt,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { trusted: row.trusted !== 0, ref: row.ref ?? "" };
}

/** The reusable workflows the run calls, in place of its last attempt's. */
function putCalls(
  sql: SqlStorage,
  runId: number,
  files: readonly Plan.CallFile[],
): void {
  sql.exec("DELETE FROM ci_plan_calls WHERE run_id = ?", runId);
  for (const f of files)
    sql.exec(
      "INSERT INTO ci_plan_calls (run_id, path, source, why) VALUES (?, ?, ?, ?)",
      runId,
      f.path,
      "why" in f ? "" : f.content,
      "why" in f ? f.why : null,
    );
}

function selectCalls(sql: SqlStorage, runId: number): Plan.CallFile[] {
  return sql
    .exec<{ path: string; content: string; why: string | null }>(
      "SELECT path, source AS content, why FROM ci_plan_calls WHERE run_id = ? ORDER BY path",
      runId,
    )
    .toArray()
    .map(({ path, content, why }) =>
      why === null ? { path, content } : { path, why },
    );
}

/** One called file's source; undefined once the run is over. */
function selectCall(
  sql: SqlStorage,
  runId: number,
  path: string,
): string | undefined {
  return sql
    .exec<{ source: string }>(
      "SELECT source FROM ci_plan_calls WHERE run_id = ? AND path = ?",
      runId,
      path,
    )
    .toArray()[0]?.source;
}

/** Its concurrency group let it go, or it was cancelled: its steps go on. */
function releaseRun(sql: SqlStorage, runId: number): void {
  sql.exec("UPDATE ci_plans SET held = 0 WHERE run_id = ?", runId);
}

/** Another try at a step that couldn't be made; how many there were. */
function countTry(sql: SqlStorage, runId: number): number {
  return (
    sql
      .exec<{ tries: number }>(
        "UPDATE ci_plans SET tries = tries + 1 WHERE run_id = ? RETURNING tries",
        runId,
      )
      .toArray()[0]?.tries ?? 0
  );
}

function clearTries(sql: SqlStorage, runId: number): void {
  sql.exec(
    "UPDATE ci_plans SET tries = 0 WHERE run_id = ? AND tries > 0",
    runId,
  );
}

/** The run is over: its plan goes, and all of its jobs' but what a partial re-run needs. */
function dropRun(sql: SqlStorage, runId: number): void {
  sql.exec("DELETE FROM ci_plans WHERE run_id = ?", runId);
  sql.exec("DELETE FROM ci_plan_calls WHERE run_id = ?", runId);
  sql.exec(
    "UPDATE ci_job_plans SET needs = '{}', secrets = '[]' WHERE run_id = ? AND needs != '{}'",
    runId,
  );
}

// ---- its jobs ----

type JobRow = {
  readonly jobId: number;
  readonly runId: number;
  readonly fileId: string;
  readonly matrix: string;
  readonly strategy: string;
  readonly late: number;
  readonly phase: Plans.Phase;
  readonly needs: string;
  readonly secrets: string;
  readonly continues: number;
  readonly outputs: string;
  readonly placedAt: number | null;
  readonly sentAt: number | null;
  readonly nextAt: number | null;
  readonly seenAt: number | null;
  readonly ranAt: number | null;
  readonly cancelAt: number | null;
  readonly tries: number;
  readonly error: string | null;
  readonly instance: Plan.Instance | null;
  readonly computerAsks: string | null;
  readonly computerId: string | null;
  readonly computerName: string | null;
  readonly call: string | null;
  readonly environment: string | null;
  readonly environmentId: number | null;
  readonly environmentRules: string | null;
  readonly environmentSecrets: string | null;
};

const JOB_COLUMNS =
  "job_id AS jobId, run_id AS runId, file_id AS fileId, matrix, strategy, late, phase, needs, secrets, " +
  "continues, outputs, placed_at AS placedAt, sent_at AS sentAt, next_at AS nextAt, seen_at AS seenAt, ran_at AS ranAt, " +
  "cancel_at AS cancelAt, tries, error, instance, computer_asks AS computerAsks, computer_id AS computerId, " +
  "computer_name AS computerName, call, environment, environment_id AS environmentId, environment_rules AS environmentRules, environment_secrets AS environmentSecrets";

const fromJobRow = ({
  computerAsks,
  computerId,
  computerName,
  call,
  environment,
  environmentId,
  environmentRules,
  environmentSecrets,
  ...r
}: JobRow): Plans.Job => ({
  ...r,
  environment:
    environment === null
      ? undefined
      : {
          name: environment,
          id: environmentId ?? undefined,
          rules: environmentRules ?? undefined,
          secrets: JSON.parse(
            environmentSecrets ?? "[]",
          ) as Plans.Job["secrets"],
        },
  call: call === null ? undefined : (JSON.parse(call) as Plan.Call),
  computerAsks:
    computerAsks === null
      ? undefined
      : (JSON.parse(computerAsks) as Plan.Computer),
  computer:
    computerId === null
      ? undefined
      : { id: computerId, name: computerName ?? computerId },
  matrix: JSON.parse(r.matrix) as Plan.JsonObject,
  strategy: JSON.parse(r.strategy) as Plan.JsonObject,
  late: r.late !== 0,
  needs: JSON.parse(r.needs) as Plan.JsonObject,
  secrets: JSON.parse(r.secrets) as Plans.Job["secrets"],
  continues: r.continues !== 0,
  outputs: JSON.parse(r.outputs) as Plans.Outputs,
  instance: r.instance ?? undefined,
});

/** A job's plan; a late job's own row is put again as the first of the jobs that take its place. */
function putJob(sql: SqlStorage, j: Plans.JobDef): void {
  sql.exec(
    "INSERT OR REPLACE INTO ci_job_plans (job_id, run_id, file_id, matrix, strategy, late, phase, continues, outputs, call) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    j.jobId,
    j.runId,
    j.fileId,
    JSON.stringify(j.matrix),
    JSON.stringify(j.strategy),
    j.late ? 1 : 0,
    j.phase,
    j.continues ? 1 : 0,
    JSON.stringify(j.outputs),
    j.call === undefined ? null : JSON.stringify(j.call),
  );
}

function selectJob(sql: SqlStorage, jobId: number): Plans.Job | undefined {
  const row = sql
    .exec<JobRow>(
      "SELECT " + JOB_COLUMNS + " FROM ci_job_plans WHERE job_id = ?",
      jobId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromJobRow(row);
}

/** A run's jobs' plans, every attempt's, in the order they were made. */
function selectJobs(sql: SqlStorage, runId: number): Plans.Job[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        JOB_COLUMNS +
        " FROM ci_job_plans WHERE run_id = ? ORDER BY job_id",
      runId,
    )
    .toArray()
    .map(fromJobRow);
}

/** The planner said it's ready: what it's given, and where it waits next. */
function setReady(
  sql: SqlStorage,
  jobId: number,
  ready: Plan.Ready,
  /** The environment whose rules it met; undefined when it names none. */
  environment: Omit<Plans.Environment, "secrets"> | undefined,
  phase: "group" | "place",
): void {
  sql.exec(
    "UPDATE ci_job_plans SET phase = ?, needs = ?, secrets = ?, continues = ?, instance = ?, computer_asks = ?, " +
      "environment = ?, environment_id = ?, environment_rules = ?, environment_secrets = ? WHERE job_id = ? AND phase = 'waiting'",
    phase,
    JSON.stringify(ready.needs),
    JSON.stringify(ready.allSecrets ? "all" : ready.secrets),
    ready.continues ? 1 : 0,
    ready.instance ?? null,
    ready.computer === undefined ? null : JSON.stringify(ready.computer),
    environment?.name ?? null,
    environment?.id ?? null,
    environment?.rules ?? null,
    ready.environment === undefined
      ? null
      : JSON.stringify(
          ready.environment.allSecrets ? "all" : ready.environment.secrets,
        ),
    jobId,
  );
}

/**
 * It was on its way to a machine and never went: its turn comes again, at its run's next step. The
 * caller queues that, and gives back what it held.
 */
function setWaiting(sql: SqlStorage, jobId: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET phase = 'waiting', placed_at = NULL, sent_at = NULL, next_at = NULL, tries = 0, " +
      "error = NULL, computer_id = NULL, computer_name = NULL WHERE job_id = ? AND phase = 'starting'",
    jobId,
  );
}

/** Its concurrency group let it go: it waits for a place. */
function leaveGroup(sql: SqlStorage, jobId: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET phase = 'place' WHERE job_id = ? AND phase = 'group'",
    jobId,
  );
}

/** It has a place: its container is asked for from now. */
function setPlaced(sql: SqlStorage, jobId: number, now: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET phase = 'starting', placed_at = ?, next_at = ? WHERE job_id = ? AND phase = 'place'",
    now,
    now,
    jobId,
  );
}

/** Its container is asked for (again), before the call; asked once more at `next` if it never reports. */
function setSent(
  sql: SqlStorage,
  jobId: number,
  now: number,
  next: number,
): void {
  sql.exec(
    "UPDATE ci_job_plans SET sent_at = COALESCE(sent_at, ?), next_at = ? " +
      "WHERE job_id = ? AND phase = 'starting'",
    now,
    next,
    jobId,
  );
}

/** What went wrong with its start or stop, another try counted, and when to try again. */
function setRetry(
  sql: SqlStorage,
  jobId: number,
  next: number,
  error: string,
): void {
  sql.exec(
    "UPDATE ci_job_plans SET next_at = ?, error = ?, tries = tries + 1 " +
      "WHERE job_id = ? AND phase IN ('starting', 'stopping')",
    next,
    error.slice(0, MAX_ERROR),
    jobId,
  );
}

/**
 * The job made a call of its own: it runs. A write at most every SEEN_EVERY_MS. False for one that
 * was never started, or is over: no call is its.
 */
function heard(sql: SqlStorage, jobId: number, now: number): boolean {
  const phase = selectJob(sql, jobId)?.phase;
  if (phase !== "starting" && phase !== "running") return false;
  sql.exec(
    "UPDATE ci_job_plans SET phase = 'running', seen_at = ?1, ran_at = COALESCE(ran_at, ?1), next_at = NULL, error = NULL " +
      "WHERE job_id = ?2 AND (phase = 'starting' OR (phase = 'running' AND seen_at < ?3))",
    now,
    jobId,
    now - SEEN_EVERY_MS,
  );
  return true;
}

function setOutputs(
  sql: SqlStorage,
  jobId: number,
  outputs: Plans.Outputs,
): void {
  sql.exec(
    "UPDATE ci_job_plans SET outputs = ? WHERE job_id = ?",
    JSON.stringify(outputs),
    jobId,
  );
}

/** How many characters the run's other jobs' outputs take, this attempt's and those carried over. */
function outputsBesides(
  sql: SqlStorage,
  runId: number,
  jobId: number,
  attempt: number,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COALESCE(SUM(LENGTH(p.outputs)), 0) AS n FROM ci_job_plans p JOIN ci_checks c ON c.check_id = p.job_id " +
        "WHERE p.run_id = ? AND p.job_id != ? AND c.attempt = ?",
      runId,
      jobId,
      attempt,
    )
    .one().n;
}

/** Whether job `jobId` was told to stop (a person's cancel, its group's, its computer taken off). */
function toldToStop(sql: SqlStorage, jobId: number): boolean {
  return (
    sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ci_job_plans WHERE job_id = ? AND cancel_at IS NOT NULL",
        jobId,
      )
      .one().n > 0
  );
}

/** Ask a job that was started to stop: when it was first asked. */
function setCancel(sql: SqlStorage, jobId: number, now: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET cancel_at = COALESCE(cancel_at, ?) WHERE job_id = ?",
    now,
    jobId,
  );
}

/**
 * The job is over: whatever its container is doing, it's to be stopped, and it keeps its place until
 * it is. One whose container was never asked for has nothing to stop. Its run takes its next step.
 */
function setOver(sql: SqlStorage, jobId: number, now: number): void {
  const before = selectJob(sql, jobId);
  if (
    before === undefined ||
    before.phase === "over" ||
    before.phase === "stopping"
  )
    return;
  const stops = before.sentAt !== null;
  sql.exec(
    "UPDATE ci_job_plans SET phase = ?, next_at = ?, tries = 0, error = NULL WHERE job_id = ?",
    stops ? "stopping" : "over",
    stops ? now : null,
    jobId,
  );
  armStep(sql, before.runId, now);
  // Its container to stop, or the place it had or waited for to give back.
  if (stops || before.phase === "starting" || before.phase === "place")
    armPump(sql, now);
}

/** Its container is stopped. */
function setStopped(sql: SqlStorage, jobId: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET phase = 'over', next_at = NULL, error = NULL WHERE job_id = ? AND phase = 'stopping'",
    jobId,
  );
}

// ---- the jobs in flight ----

/** Most jobs of one computer's ended as it's taken off: it runs 4 at once at most (githostd workflows.rs). */
const MAX_ON_COMPUTER = 20;

/**
 * The jobs in flight, by their index. SQLite uses a partial index only where the query repeats the
 * index's own condition, so each read below starts with this and then narrows it: by `phase` alone it
 * would read every job the repository ever ran.
 */
const IN_FLIGHT =
  "FROM ci_job_plans INDEXED BY ci_job_plans_live WHERE phase IN ('place', 'starting', 'running', 'stopping')";

/**
 * The jobs holding one of the payer's places, at most `limit`. A job on a person's own computer holds
 * none: the places are githost's Containers.
 */
function selectHolding(sql: SqlStorage, limit: number): number[] {
  return sql
    .exec<{ jobId: number }>(
      "SELECT job_id AS jobId " +
        IN_FLIGHT +
        " AND phase IN ('starting', 'running', 'stopping') AND computer_asks IS NULL ORDER BY job_id LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.jobId);
}

/** The jobs waiting for a place, the oldest first, at most `limit`. */
function selectWanting(sql: SqlStorage, limit: number): number[] {
  return sql
    .exec<{ jobId: number }>(
      "SELECT job_id AS jobId " +
        IN_FLIGHT +
        " AND phase = 'place' AND computer_asks IS NULL ORDER BY job_id LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.jobId);
}

/**
 * Jobs for a person's own computer waiting for a place start at once, since they need none: the
 * computer's own slots are its limit. Their ids, at most `limit`, for what a place's start sets going.
 */
function placeComputerJobs(
  sql: SqlStorage,
  now: number,
  limit: number,
): number[] {
  return sql
    .exec<{ jobId: number }>(
      "UPDATE ci_job_plans SET phase = 'starting', placed_at = ?, next_at = ? WHERE job_id IN (" +
        "SELECT job_id " +
        IN_FLIGHT +
        " AND phase = 'place' AND computer_asks IS NOT NULL ORDER BY job_id LIMIT ?) RETURNING job_id AS jobId",
      now,
      now,
      limit,
    )
    .toArray()
    .map((r) => r.jobId);
}

/**
 * The jobs a computer has taken and not finished, oldest first. One only sent to it isn't its yet: it
 * can't take it once it's off the list, and the pump sends it elsewhere.
 */
function selectOnComputer(sql: SqlStorage, runnerId: string): number[] {
  return sql
    .exec<{ readonly jobId: number }>(
      "SELECT job_id AS jobId " +
        IN_FLIGHT +
        " AND phase = 'running' AND computer_id = ? ORDER BY job_id LIMIT ?",
      runnerId,
      MAX_ON_COMPUTER,
    )
    .toArray()
    .map((r) => r.jobId);
}

/** The computer a job is sent to, before the call: only it may take the job from now. */
function setComputer(
  sql: SqlStorage,
  jobId: number,
  computer: { readonly id: string; readonly name: string },
): void {
  sql.exec(
    "UPDATE ci_job_plans SET computer_id = ?, computer_name = ? WHERE job_id = ? AND phase = 'starting'",
    computer.id,
    computer.name,
    jobId,
  );
}

/** Jobs in `phase` to do something about by `now`, the longest due first, at most `limit`. */
function selectDue(
  sql: SqlStorage,
  phase: "starting" | "stopping",
  now: number,
  limit: number,
): Plans.Job[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        JOB_COLUMNS +
        " " +
        IN_FLIGHT +
        " AND phase = ? AND next_at <= ? ORDER BY next_at, job_id LIMIT ?",
      phase,
      now,
      limit,
    )
    .toArray()
    .map(fromJobRow);
}

/** Jobs told to stop whose runner hasn't been called about it, at most `limit`. */
function selectUntold(sql: SqlStorage, limit: number): Plans.Job[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        JOB_COLUMNS +
        " " +
        IN_FLIGHT +
        " AND phase = 'running' AND cancel_at IS NOT NULL AND next_at IS NULL " +
        "ORDER BY job_id LIMIT ?",
      limit,
    )
    .toArray()
    .map(fromJobRow);
}

/** Its runner was called about its cancel, whatever came of it: once is enough. */
function setCancelSent(sql: SqlStorage, jobId: number, now: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET next_at = ? WHERE job_id = ? AND phase = 'running'",
    now,
    jobId,
  );
}

/** What's the matter with a job in flight: it has gone quiet, was never taken, or won't stop. */
type Trouble = "silent" | "never" | "stubborn";

interface Limits {
  /** A running job not heard from since. */
  readonly silent: number;
  /** A starting one placed before, whose container never came. */
  readonly never: number;
  /** The same for one a person's own computer is to take. */
  readonly neverOnComputer: number;
  /** One told to stop before, still going. */
  readonly stubborn: number;
}

/** The jobs in flight past a limit, at most `limit`. */
function selectTrouble(
  sql: SqlStorage,
  at: Limits,
  limit: number,
): { readonly jobId: number; readonly what: Trouble }[] {
  return sql
    .exec<{ jobId: number; what: Trouble }>(
      "SELECT job_id AS jobId, CASE WHEN cancel_at < ?3 THEN 'stubborn' WHEN phase = 'running' THEN 'silent' ELSE 'never' END AS what " +
        IN_FLIGHT +
        " AND phase IN ('starting', 'running') AND (cancel_at < ?3 OR " +
        "(phase = 'running' AND seen_at < ?1) OR (phase = 'starting' AND " +
        "placed_at < CASE WHEN computer_asks IS NULL THEN ?2 ELSE ?5 END)) ORDER BY job_id LIMIT ?4",
      at.silent,
      at.never,
      at.stubborn,
      limit,
      at.neverOnComputer,
    )
    .toArray();
}

/** When the pump next has something to do: the soonest start or stop due, and the first cancel asked. */
function selectNext(sql: SqlStorage): {
  readonly active: boolean;
  /** How many jobs are in flight. */
  readonly inFlight: number;
  readonly due: number | null;
  readonly cancelAt: number | null;
  readonly untold: boolean;
} {
  const r = sql
    .exec<{
      active: number;
      due: number | null;
      cancelAt: number | null;
      untold: number;
    }>(
      "SELECT COUNT(*) AS active, MIN(CASE WHEN phase IN ('starting', 'stopping') THEN next_at END) AS due, " +
        "MIN(CASE WHEN phase IN ('starting', 'running') THEN cancel_at END) AS cancelAt, " +
        "COALESCE(SUM(phase = 'running' AND cancel_at IS NOT NULL AND next_at IS NULL), 0) AS untold " +
        IN_FLIGHT,
    )
    .one();
  return {
    active: r.active > 0,
    inFlight: r.active,
    due: r.due,
    cancelAt: r.cancelAt,
    untold: r.untold > 0,
  };
}

export type { StepMessage, PumpMessage, Trouble, Limits };
export {
  putCalls,
  selectCall,
  selectCalls,
  toldToStop,
  SEEN_EVERY_MS,
  armPump,
  armStep,
  clearTries,
  countTry,
  disarmPump,
  dropRun,
  selectTrust,
  ensureStep,
  heard,
  leaveGroup,
  outputsBesides,
  putJob,
  putRun,
  releaseRun,
  selectDue,
  selectHolding,
  selectJob,
  selectJobs,
  selectNext,
  selectPumpDue,
  selectRun,
  selectTold,
  selectTrouble,
  selectUntold,
  selectWanting,
  placeComputerJobs,
  selectOnComputer,
  setComputer,
  setCancel,
  setCancelSent,
  setOutputs,
  setOver,
  setPlaced,
  setReady,
  setRetry,
  setSent,
  setStopped,
  setTold,
  setWaiting,
};
