// The jobs aspect's tables: the jobs githost asks of the runner, their leases, and the retention
// mark. Only this module writes them. Every read is bounded.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/runner-queue/jobs/0001-tables.sql";
import migration0002 from "../../../migrations/runner-queue/jobs/0002-one-index.sql";
import migration0003 from "../../../migrations/runner-queue/jobs/0003-waiting.sql";
import migration0004 from "../../../migrations/runner-queue/jobs/0004-taking.sql";
import migration0005 from "../../../migrations/runner-queue/jobs/0005-held.sql";
import migration0006 from "../../../migrations/runner-queue/jobs/0006-save.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as RunnerQueue from "../runner-queue.ts";
import { readResult, readSpec } from "../stored.ts";

const jobsMigrations: readonly Migration[] = [
  { aspect: "jobs", version: 1, name: "tables", sql: migration0001 },
  { aspect: "jobs", version: 2, name: "one-index", sql: migration0002 },
  { aspect: "jobs", version: 3, name: "waiting", sql: migration0003 },
  { aspect: "jobs", version: 4, name: "taking", sql: migration0004 },
  { aspect: "jobs", version: 5, name: "held", sql: migration0005 },
  { aspect: "jobs", version: 6, name: "save", sql: migration0006 },
];

/** How long a taken job is the runner's before it's offered again. */
const LEASE_MS = 120_000;
/** Leases a job may lapse before it fails, as the runner's answer would. */
const MAX_TRIES = 10;
/**
 * How long past its lease a taken job may go unanswered before it fails, however few times it was
 * taken. A runner holding a job it's still working on doesn't take it again, so a hung one would be
 * held forever, and every job of its agent's after it (a stop) behind it. Past githostd's longest
 * step before an answer, a clone of 15 minutes.
 */
const SILENT_MS = 20 * 60_000;
/** How far back done jobs are kept for the runner's page: the newest this many jobs, done or not. */
const KEEP_DONE = 200;
/** Most jobs waiting at once on one runner; past it, enqueue refuses. */
const MAX_OPEN_JOBS = 1_000;

/** Jobs that take a place among the runner's running sessions: they wait while it's full. */
const NEEDS_ROOM: readonly RunnerQueue.JobKind[] = ["start", "wake", "resume"];

/**
 * Jobs that keep a place from when the runner has taken them until it has answered: one opening a session, and one
 * ending it, since the session runs there until it has ended. A wake's session is running already, so it's counted.
 */
const KEEPS_PLACE: readonly RunnerQueue.JobKind[] = [
  "start",
  "resume",
  "fresh",
  "stop",
  "retire",
];
const PLACES_KEPT =
  " FROM jobs INDEXED BY jobs_leased WHERE state = 'leased' AND kind IN (" +
  KEEPS_PLACE.map((k) => "'" + k + "'").join(", ") +
  ")";

type JobRow = {
  readonly seq: number;
  readonly id: string;
  readonly kind: RunnerQueue.JobKind;
  readonly agentId: number;
  readonly agentLogin: string;
  readonly session: string;
  readonly spec: string;
  readonly state: "queued" | "leased" | "done";
  readonly leaseUntil: number | null;
  readonly tries: number;
  readonly createdAt: number;
  readonly doneAt: number | null;
  readonly result: string | null;
};

const COLUMNS =
  "seq, job_id AS id, kind, agent_id AS agentId, agent_login AS agentLogin, session, spec, state, " +
  "lease_until AS leaseUntil, tries, created_at AS createdAt, done_at AS doneAt, result";

/**
 * The jobs not done, through their index, which holds them and no other: named, so a query never reads the
 * kept done jobs to find the few that are open. What's asked of a state, a session or an agent is
 * looked for among these.
 */
const OPEN = "jobs INDEXED BY jobs_open WHERE state != 'done'";
/** One session's open jobs: a few rows of jobs_session, however many are open. */
const BY_SESSION = "jobs INDEXED BY jobs_session WHERE state != 'done'";

/** A job as the contract shows it. */
function stored(r: JobRow): RunnerQueue.StoredJob {
  return {
    id: r.id,
    kind: r.kind,
    agentId: r.agentId,
    session: r.session,
    state: r.state,
    tries: r.tries,
    createdAt: r.createdAt,
    doneAt: r.doneAt,
    result: r.result === null ? null : readResult(r.result),
    spec: readSpec(r.spec),
  };
}

function selectJob(sql: SqlStorage, id: string): JobRow | undefined {
  return sql
    .exec<JobRow>("SELECT " + COLUMNS + " FROM jobs WHERE job_id = ?", id)
    .toArray()[0];
}

/** The newest jobs, open and done (1 to 100). */
function selectRecent(sql: SqlStorage, limit: number): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " + COLUMNS + " FROM jobs ORDER BY seq DESC LIMIT ?",
      Math.max(1, Math.min(limit, 100)),
    )
    .toArray();
}

/** Every job not done, oldest first: all of them, since a queue takes no more than MAX_OPEN_JOBS. */
function selectOpen(sql: SqlStorage): JobRow[] {
  return sql
    .exec<JobRow>("SELECT " + COLUMNS + " FROM " + OPEN + " ORDER BY seq")
    .toArray();
}

/**
 * The starts, wakes and renewals no runner has taken, which a runner held on its person holds (held/):
 * through jobs_open, at most MAX_OPEN_JOBS.
 */
function selectQueuedStarts(
  sql: SqlStorage,
): { readonly id: string; readonly agentId: number }[] {
  return sql
    .exec<{ id: string; agentId: number }>(
      "SELECT job_id AS id, agent_id AS agentId FROM " +
        OPEN +
        " AND state = 'queued' AND kind IN ('start', 'wake', 'resume', 'fresh')",
    )
    .toArray();
}

/**
 * Up to `most` of the starts and wakes in line for a place, but for those their person's Stop holds: through
 * jobs_open, at most MAX_OPEN_JOBS.
 */
function selectWaitingForRoom(
  sql: SqlStorage,
  most: number,
): { readonly id: string; readonly agentId: number }[] {
  return sql
    .exec<{ id: string; agentId: number }>(
      "SELECT job_id AS id, agent_id AS agentId FROM " +
        OPEN +
        " AND state = 'queued' AND held_at IS NULL AND kind IN (" +
        NEEDS_ROOM.map((k) => "'" + k + "'").join(", ") +
        ") LIMIT ?",
      most,
    )
    .toArray();
}

/** The kinds of job that run a session, which their codespace's person can hold (codespace-ops.ts). */
const RUNS = "kind IN ('start', 'wake', 'resume', 'fresh')";
/** The jobs held so: a few rows of their own index. */
const HELD =
  "jobs INDEXED BY jobs_held WHERE held_at IS NOT NULL AND state != 'done'";

/** Every start, wake and renewal under way is held from `at`; one held already keeps its own. How many. */
function holdOpen(sql: SqlStorage, at: number): number {
  return sql
    .exec(
      "UPDATE jobs INDEXED BY jobs_open SET held_at = ? WHERE state != 'done' AND held_at IS NULL AND " +
        RUNS +
        " RETURNING seq",
      at,
    )
    .toArray().length;
}

/** This one is held from `at`, if it runs a session and isn't held. Whether that changed anything. */
function holdJob(sql: SqlStorage, id: string, at: number): boolean {
  return (
    sql
      .exec(
        "UPDATE jobs SET held_at = ? WHERE job_id = ? AND state = 'queued' AND held_at IS NULL AND " +
          RUNS +
          " RETURNING seq",
        at,
        id,
      )
      .toArray().length > 0
  );
}

/**
 * The starts and renewals a person asked for that no runner has are held from `at`: their computer is out of touch,
 * and they're handed to it only once they're known to be wanted still (stands-actor.ts). Through jobs_open.
 */
function holdLasting(sql: SqlStorage, at: number): void {
  sql.exec(
    "UPDATE jobs INDEXED BY jobs_open SET held_at = ? WHERE state != 'done' AND state = 'queued' AND held_at IS NULL " +
      "AND kind IN ('start', 'resume', 'fresh') AND json_extract(spec, '$.lasts') = 1",
    at,
  );
}

/** Whether it's a start a person asked for, which waits for its computer (one row). */
function isLasting(sql: SqlStorage, id: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM jobs WHERE job_id = ? AND json_extract(spec, '$.lasts') = 1",
        id,
      )
      .toArray().length > 0
  );
}

/** Whether it's held and no runner has it (one row). */
function isWaitingSo(sql: SqlStorage, id: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM jobs WHERE job_id = ? AND state = 'queued' AND held_at IS NOT NULL",
        id,
      )
      .toArray().length > 0
  );
}

/** This one goes on, if no runner has it and it was held. Whether that changed anything. */
function letJobGo(sql: SqlStorage, id: string): boolean {
  return (
    sql
      .exec(
        "UPDATE jobs SET held_at = NULL WHERE job_id = ? AND state = 'queued' AND held_at IS NOT NULL RETURNING seq",
        id,
      )
      .toArray().length > 0
  );
}

/** The held jobs go on: all of them, or one agent's held before `before`. How many. */
function letGo(
  sql: SqlStorage,
  of?: { readonly agentId: number; readonly before: number },
): number {
  const go = "UPDATE " + HELD.replace(" WHERE ", " SET held_at = NULL WHERE ");
  return (
    of === undefined
      ? sql.exec(go + " RETURNING seq")
      : sql.exec(
          go + " AND agent_id = ? AND held_at < ? RETURNING seq",
          of.agentId,
          of.before,
        )
  ).toArray().length;
}

/** The jobs a Stop held at `at` go on: its machine didn't take it. */
function letGoFrom(sql: SqlStorage, at: number): void {
  sql.exec(
    "UPDATE " +
      HELD.replace(" WHERE ", " SET held_at = NULL WHERE ") +
      " AND held_at = ?",
    at,
  );
}

/** The held jobs no runner has, for their agents' Accounts to be told. */
function selectHeldStarts(sql: SqlStorage): {
  readonly id: string;
  readonly agentId: number;
  readonly session: string;
  readonly login: string;
}[] {
  return sql
    .exec<{ id: string; agentId: number; session: string; login: string }>(
      "SELECT job_id AS id, agent_id AS agentId, session, json_extract(spec, '$.agent.login') AS login FROM " +
        HELD +
        " AND state = 'queued' ORDER BY seq",
    )
    .toArray();
}

/** The wakes no runner has of agents cut off in the middle of a turn (cut-ops.ts), which go on by themselves. */
function selectCutWakes(sql: SqlStorage): readonly {
  readonly id: string;
  readonly login: string;
}[] {
  return sql
    .exec<{ id: string; login: string }>(
      "SELECT job_id AS id, json_extract(spec, '$.agent.login') AS login FROM " +
        OPEN +
        " AND kind = 'wake' AND state = 'queued' AND held_at IS NULL " +
        "AND json_extract(spec, '$.cut') IS NOT NULL ORDER BY seq",
    )
    .toArray();
}

function countOpen(sql: SqlStorage): number {
  return sql
    .exec<{ readonly n: number }>("SELECT count(*) AS n FROM " + OPEN)
    .one().n;
}

/** The agent the session's newest job was for, as a runner is told it. */
function selectAgent(
  sql: SqlStorage,
  session: string,
): RunnerQueue.JobAgent | undefined {
  const row = sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs INDEXED BY jobs_session WHERE session = ? ORDER BY seq DESC LIMIT 1",
      session,
    )
    .toArray()[0];
  return row === undefined ? undefined : readSpec(row.spec).agent;
}

/** A job of that kind for the session not yet answered: many ask for one, and it's done once. */
function selectWaiting(
  sql: SqlStorage,
  session: string,
  kind: RunnerQueue.JobSpec["kind"],
): string | undefined {
  return sql
    .exec<{ readonly id: string }>(
      "SELECT job_id AS id FROM " +
        BY_SESSION +
        " AND session = ? AND kind = ? LIMIT 1",
      session,
      kind,
    )
    .toArray()[0]?.id;
}

/** The job that opened the session (its start, resume or renewal), in whatever state, if kept. */
function selectOpening(sql: SqlStorage, session: string): string | undefined {
  return sql
    .exec<{ readonly id: string }>(
      "SELECT job_id AS id FROM jobs INDEXED BY jobs_session WHERE session = ? AND kind IN ('start', 'resume', 'fresh') ORDER BY seq LIMIT 1",
      session,
    )
    .toArray()[0]?.id;
}

/** The session's start, resume, renewal or wake, when no runner has ever taken it. */
function selectUntaken(sql: SqlStorage, session: string): JobRow | undefined {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM " +
        BY_SESSION +
        " AND session = ? AND kind IN ('start', 'resume', 'fresh', 'wake') AND state = 'queued' ORDER BY seq LIMIT 1",
      session,
    )
    .toArray()[0];
}

/** The saves of what the agent left here that no runner has. */
function selectUntakenSaves(sql: SqlStorage, agentId: number): string[] {
  return sql
    .exec<{ readonly id: string }>(
      "SELECT job_id AS id FROM " +
        ENDING +
        " AND kind = 'save' AND state = 'queued' AND agent_id = ?",
      agentId,
    )
    .toArray()
    .map((job) => job.id);
}

/** Whether a job for the session is queued or leased, not yet answered. */
function inFlight(sql: SqlStorage, session: string): boolean {
  return (
    sql
      .exec<{ readonly one: number }>(
        "SELECT 1 AS one FROM " + BY_SESSION + " AND session = ? LIMIT 1",
        session,
      )
      .toArray().length > 0
  );
}

/** Whether a job that ends `session` isn't done: a stop, or its agent's retire. */
function isEnding(sql: SqlStorage, session: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM " +
          BY_SESSION +
          " AND session = ? AND kind IN ('stop', 'retire') LIMIT 1",
        session,
      )
      .toArray().length > 0
  );
}

/** How many jobs for `session` aren't done. */
function countOpenFor(sql: SqlStorage, session: string): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM " + BY_SESSION + " AND session = ?",
      session,
    )
    .one().n;
}

function insertJob(
  sql: SqlStorage,
  job: {
    readonly id: string;
    readonly agentId: number;
    readonly spec: RunnerQueue.JobSpec;
  },
  now: number,
): JobRow {
  return sql
    .exec<JobRow>(
      "INSERT INTO jobs (job_id, kind, agent_id, agent_login, session, spec, state, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, 'queued', ?) RETURNING " +
        COLUMNS,
      job.id,
      job.spec.kind,
      job.agentId,
      job.spec.agent.login.toLowerCase(),
      job.spec.session,
      JSON.stringify(job.spec),
      now,
    )
    .one();
}

/**
 * Places taken: sessions running, and what the runner has taken but not answered that keeps one (KEEPS_PLACE). A
 * start still queued takes none: it's what waits for a place. Nor does an end still queued, which is taken first.
 */
function busy(sql: SqlStorage): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT (SELECT count(*) FROM sessions WHERE state != 'ended' AND state = 'running') + " +
        "(SELECT count(*)" +
        PLACES_KEPT +
        ") AS n",
    )
    .one().n;
}

/** Whether `busy` has reached `capacity`, reading no more sessions and jobs than that. */
function isFull(sql: SqlStorage, capacity: number): boolean {
  return (
    sql
      .exec<{ readonly n: number }>(
        "SELECT count(*) AS n FROM (SELECT 1 FROM sessions WHERE state != 'ended' AND state = 'running' " +
          "UNION ALL SELECT 1" +
          PLACES_KEPT +
          " LIMIT ?)",
        capacity,
      )
      .one().n >= capacity
  );
}

/**
 * Places taken or about to be, counted up to `most`: sessions running or starting, and those asleep with a wake in
 * line. Not one its person's Stop holds, which goes nowhere until they let it. For whoever picks a computer
 * (said/said-actor.ts): unlike `busy`, a start counts from when it's queued. Read from the live sessions, each
 * with its agent's own jobs, however many wait there.
 */
function taken(sql: SqlStorage, most: number): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM (SELECT 1 FROM sessions s WHERE s.state != 'ended' AND (s.state = 'running' OR " +
        "(s.state = 'starting' AND NOT EXISTS (SELECT 1 FROM jobs j INDEXED BY jobs_held WHERE j.held_at IS NOT NULL " +
        "AND j.state != 'done' AND j.agent_id = s.agent_id AND j.session = s.session_id)) OR " +
        "(s.state = 'asleep' AND EXISTS (SELECT 1 FROM jobs j INDEXED BY jobs_open_agent WHERE j.state != 'done' " +
        "AND j.agent_id = s.agent_id AND j.session = s.session_id AND j.kind = 'wake' AND j.held_at IS NULL))) LIMIT ?)",
      most,
    )
    .one().n;
}

/** Starts queued for a place, not taken yet, counted up to `most`: past that the answer is the same. */
function countWaiting(sql: SqlStorage, most: number): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM (SELECT 1 FROM jobs INDEXED BY jobs_waiting " +
        "WHERE state = 'queued' AND kind IN ('start', 'resume') LIMIT ?)",
      most,
    )
    .one().n;
}

/**
 * The next job the runner may take at `now`: stops and retires first, so nothing new starts ahead
 * of one, then in seq order; one at a time per agent (a stop never overtakes its agent's start), queued or with its lease lapsed; one needing room only if `room`.
 * One its person holds isn't there to take, nor for what comes after it to wait for.
 */
function selectNext(
  sql: SqlStorage,
  now: number,
  room: number,
  /** Only what ends something: the rest are held (jobs-ops.ts endsOnly), and one held isn't waited behind. */
  endsOnly = false,
): JobRow | undefined {
  // A workflow job is handed as it's queued, and never waits to be taken (jobs-ops.ts enqueueWorkflow).
  const takeable =
    " AND kind != 'workflow' AND held_at IS NULL" +
    " AND (state = 'queued' OR (state = 'leased' AND lease_until <= ?))" +
    " AND NOT EXISTS (SELECT 1 FROM jobs AS earlier INDEXED BY jobs_open_agent" +
    " WHERE earlier.state != 'done' AND earlier.agent_id = jobs.agent_id AND earlier.seq < jobs.seq" +
    " AND earlier.held_at IS NULL" +
    (endsOnly
      ? " AND (earlier.state = 'leased' OR earlier.kind IN ('stop', 'retire', 'remove', 'save'))"
      : "") +
    ")" +
    " ORDER BY seq LIMIT 1";
  // An end first: what's waiting to end a session is a few rows of its own index.
  const end = sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs INDEXED BY jobs_ends WHERE state != 'done' AND kind IN ('stop', 'retire')" +
        takeable,
      now,
    )
    .toArray()[0];
  if (end !== undefined) return end;
  if (endsOnly)
    return sql
      .exec<JobRow>(
        "SELECT " +
          COLUMNS +
          " FROM jobs INDEXED BY jobs_roomless" +
          " WHERE state != 'done' AND kind NOT IN ('start', 'wake', 'resume') AND kind IN ('remove', 'save')" +
          takeable,
        now,
      )
      .toArray()[0];
  // Then the oldest; with no room, the oldest that needs none (NEEDS_ROOM, as jobs_roomless).
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        (room > 0
          ? " FROM " + OPEN
          : " FROM jobs INDEXED BY jobs_roomless WHERE state != 'done' AND kind NOT IN (" +
            NEEDS_ROOM.map((k) => "'" + k + "'").join(", ") +
            ")") +
        takeable,
      now,
    )
    .toArray()[0];
}

/** A wake still in line says how its session was cut off, if it said nothing of that before. */
function sayCut(sql: SqlStorage, id: string, how: string): void {
  sql.exec(
    "UPDATE jobs SET spec = json_set(spec, '$.cut', ?) WHERE job_id = ? AND state = 'queued' " +
      "AND kind = 'wake' AND json_extract(spec, '$.cut') IS NULL",
    how,
    id,
  );
}

/** Somebody pressed for a wake still in line that githost had asked for. */
function sayPressed(sql: SqlStorage, id: string): void {
  sql.exec(
    "UPDATE jobs SET spec = json_set(spec, '$.pressed', json('true')) WHERE job_id = ? AND state = 'queued' " +
      "AND kind = 'wake' AND json_extract(spec, '$.pressed') IS NULL",
    id,
  );
}

function lease(sql: SqlStorage, seq: number, until: number): JobRow {
  return sql
    .exec<JobRow>(
      "UPDATE jobs SET state = 'leased', lease_until = ?, tries = tries + 1 WHERE seq = ? RETURNING " +
        COLUMNS,
      until,
      seq,
    )
    .one();
}

/**
 * The container that held these leases has ended, and nothing it took will be answered: each job is
 * queued again, to be the next container's first take. Queued, not left leased: a lease, lapsed or
 * not, would be failed SILENT_MS on as never answered, and a leased start would hold its own place.
 */
function releaseHeld(sql: SqlStorage): JobRow[] {
  return sql
    .exec<JobRow>(
      "UPDATE jobs INDEXED BY jobs_leased SET state = 'queued', lease_until = NULL WHERE state = 'leased' RETURNING " +
        COLUMNS,
    )
    .toArray();
}

/** The wakes it holds, queued again: the sessions they'd have woken (link-actor.ts putDown). */
function releaseWakes(sql: SqlStorage): string[] {
  return sql
    .exec<{ session: string }>(
      "UPDATE jobs INDEXED BY jobs_leased SET state = 'queued', lease_until = NULL " +
        "WHERE state = 'leased' AND kind = 'wake' RETURNING session",
    )
    .toArray()
    .map((r) => r.session);
}

/** The keys waiting to be set in the machine (at most 100 a call: past it, the next container is asked to). */
function selectKeys(sql: SqlStorage): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs INDEXED BY jobs_roomless WHERE state != 'done' AND kind NOT IN ('start', 'wake', 'resume')" +
        " AND kind = 'key' ORDER BY seq LIMIT 100",
    )
    .toArray();
}

/** Leases that lapsed for the last time, or SILENT_MS ago (at most 20 a call). */
function selectDead(sql: SqlStorage, now: number): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs INDEXED BY jobs_leased WHERE state = 'leased' AND lease_until <= ?" +
        " AND (tries >= ? OR lease_until <= ?) ORDER BY lease_until LIMIT 20",
      now,
      MAX_TRIES,
      now - SILENT_MS,
    )
    .toArray();
}

/** Whether the runner runs a session or holds a job: what its death would strand. */
function holdsAnything(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ readonly n: number }>(
        "SELECT EXISTS (SELECT 1 FROM sessions WHERE state != 'ended' AND state = 'running') OR " +
          "EXISTS (SELECT 1 FROM jobs INDEXED BY jobs_leased WHERE state = 'leased') AS n",
      )
      .one().n === 1
  );
}

/** Pushed leases past their hold (a socket's runner never answered), at most 20 a call; live rows only. */
function selectLapsed(sql: SqlStorage, now: number): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs INDEXED BY jobs_leased WHERE state = 'leased' AND lease_until <= ?" +
        " ORDER BY lease_until LIMIT 20",
      now,
    )
    .toArray();
}

/**
 * Every job the runner holds and hasn't answered, held until `until` from now, oldest first: what a
 * socket that connects anew is handed again. A lapsed lease too: one it took over HTTP before (LEASE_MS)
 * may still be running there, and a pushed job's lapse is a failure. A workflow job keeps its own hold,
 * hours long, and isn't handed again once that's past (the watch fails it). Bounded by what one runner
 * holds at once (its capacity's opening jobs and the stops ahead of them, and the workflow jobs it runs).
 */
function renewHeld(sql: SqlStorage, now: number, until: number): JobRow[] {
  return sql
    .exec<JobRow>(
      "UPDATE jobs INDEXED BY jobs_leased" +
        " SET lease_until = CASE WHEN kind = 'workflow' THEN lease_until ELSE ? END" +
        " WHERE state = 'leased' AND (kind != 'workflow' OR lease_until > ?) RETURNING " +
        COLUMNS,
      until,
      now,
    )
    .toArray()
    .sort((a, b) => a.seq - b.seq);
}

/** The most selectTakeable reads. */
const TAKEABLE = 20;

/**
 * The jobs nobody has past seq `after`, oldest first (at most TAKEABLE a call): queued, or their lease lapsed, and
 * not held by its person.
 */
function selectTakeable(sql: SqlStorage, now: number, after = 0): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM " +
        OPEN +
        " AND seq > ? AND held_at IS NULL AND (state = 'queued' OR (state = 'leased' AND lease_until <= ?)) " +
        "ORDER BY seq LIMIT ?",
      after,
      now,
      TAKEABLE,
    )
    .toArray();
}

/** When the first lease still held lapses; undefined when none is held. */
function selectNextLapse(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ readonly at: number }>(
      "SELECT lease_until AS at FROM jobs INDEXED BY jobs_leased " +
        "WHERE state = 'leased' ORDER BY lease_until LIMIT 1",
    )
    .toArray()[0]?.at;
}

function markDone(
  sql: SqlStorage,
  id: string,
  result: RunnerQueue.JobResult,
  now: number,
): JobRow {
  return sql
    .exec<JobRow>(
      "UPDATE jobs SET state = 'done', done_at = ?, result = ?, lease_until = NULL WHERE job_id = ? " +
        "RETURNING " +
        COLUMNS,
      now,
      JSON.stringify(result),
      id,
    )
    .one();
}

/** Done jobs past KEEP_DONE behind `seq`, a job just done, go, 20 a call, and the newest gone is remembered. */
function pruneDone(sql: SqlStorage, seq: number): void {
  const gone = sql
    .exec<{ readonly doneAt: number | null }>(
      "DELETE FROM jobs WHERE seq IN (SELECT seq FROM jobs WHERE seq <= ? AND state = 'done' " +
        "ORDER BY seq LIMIT 20) RETURNING done_at AS doneAt",
      seq - KEEP_DONE,
    )
    .toArray()
    .flatMap((g) => (g.doneAt === null ? [] : [g.doneAt]));
  if (gone.length > 0)
    sql
      .exec<{ readonly before: number }>(
        "INSERT INTO jobs_pruned (k, before) VALUES (1, ?) " +
          "ON CONFLICT (k) DO UPDATE SET before = max(before, excluded.before) RETURNING before",
        Math.max(...gone),
      )
      .toArray();
}

function selectPrunedBefore(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ readonly before: number }>(
        "SELECT before FROM jobs_pruned WHERE k = 1",
      )
      .toArray()[0]?.before ?? null
  );
}

/**
 * How many open jobs give the runner something to do: every one, but for those held (jobs-ops.ts endsOnly).
 * They'd keep its machine awake, and charged for, for as long as they are.
 */
function countToDo(sql: SqlStorage, now: number, held: boolean): number {
  const open = countOpen(sql) - selectHeldStarts(sql).length;
  return held
    ? open - (countQueued(sql, now) - countQueued(sql, now, true))
    : open;
}

/** How many jobs the runner could take now (for the channel's ready frame). */
function countQueued(
  sql: SqlStorage,
  now: number,
  /** Only the jobs that end a session: the rest are held (jobs-ops.ts endsOnly). */
  endsOnly = false,
): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM " +
        (endsOnly ? ENDING : OPEN) +
        " AND held_at IS NULL AND (state = 'queued' OR (state = 'leased' AND lease_until <= ?))",
      now,
    )
    .one().n;
}

/** Whether any job is open: a row at most. */
function anyOpen(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM " + OPEN + " LIMIT 1").toArray().length > 0;
}

/**
 * Whether any job waits to be taken, as countQueued counts them (queued, or its lease run out). The
 * first such in seq order ends the read, so it reads past only the leases still held, which a runner's
 * capacity bounds, and the jobs its person holds, one at most for each agent asleep in their codespace.
 */
function anyQueued(sql: SqlStorage, now: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM " +
          OPEN +
          " AND held_at IS NULL AND (state = 'queued' OR (state = 'leased' AND lease_until <= ?)) LIMIT 1",
        now,
      )
      .toArray().length > 0
  );
}

/** `anyQueued`, but for what ends a session: it reads past those too, one at most for each session kept there. */
function anyQueuedRun(sql: SqlStorage, now: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM " +
          OPEN +
          " AND held_at IS NULL AND kind NOT IN ('stop', 'retire', 'remove', 'save')" +
          " AND (state = 'queued' OR (state = 'leased' AND lease_until <= ?)) LIMIT 1",
        now,
      )
      .toArray().length > 0
  );
}

/** The kinds of job that end a session, or are for the folder of one that has (stop, retire, remove, save): a container is started for those (boot-actor.ts endsAsk). */
const ENDING =
  "jobs INDEXED BY jobs_ending WHERE state != 'done' AND kind IN ('stop', 'retire', 'remove', 'save')";

/** Whether any job that ends a session waits to be taken: a row or two, however many are open. */
function anyQueuedEnd(sql: SqlStorage, now: number): boolean {
  return (
    sql
      .exec("SELECT 1 FROM " + ENDING + " AND state = 'queued' LIMIT 1")
      .toArray().length > 0 ||
    sql
      .exec(
        "SELECT 1 FROM " +
          ENDING +
          " AND state = 'leased' AND lease_until <= ? LIMIT 1",
        now,
      )
      .toArray().length > 0
  );
}

/** The stops no runner has, oldest first, at most `limit`. */
function selectQueuedStops(sql: SqlStorage, limit: number): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM " +
        ENDING +
        " AND kind = 'stop' AND state = 'queued' ORDER BY seq LIMIT ?",
      limit,
    )
    .toArray();
}

/** The stops, retires and saves queued by `at` and not done, oldest first, at most `limit`. */
function selectEndsBefore(
  sql: SqlStorage,
  at: number,
  limit: number,
): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM " +
        ENDING +
        " AND kind != 'remove' AND created_at <= ? ORDER BY seq LIMIT ?",
      at,
      limit,
    )
    .toArray();
}

export type { JobRow };
export {
  anyOpen,
  anyQueued,
  anyQueuedEnd,
  anyQueuedRun,
  sayCut,
  sayPressed,
  selectAgent,
  holdJob,
  holdLasting,
  isLasting,
  isWaitingSo,
  letJobGo,
  holdOpen,
  holdsAnything,
  renewHeld,
  selectLapsed,
  KEEP_DONE,
  LEASE_MS,
  MAX_OPEN_JOBS,
  NEEDS_ROOM,
  KEEPS_PLACE,
  MAX_TRIES,
  SILENT_MS,
  jobsMigrations as migrations,
  busy,
  isFull,
  countWaiting,
  countOpen,
  countToDo,
  countOpenFor,
  isEnding,
  TAKEABLE,
  countQueued,
  inFlight,
  insertJob,
  lease,
  letGo,
  letGoFrom,
  markDone,
  pruneDone,
  releaseHeld,
  releaseWakes,
  selectDead,
  selectHeldStarts,
  selectCutWakes,
  selectJob,
  selectKeys,
  selectNext,
  taken,
  selectNextLapse,
  selectQueuedStops,
  selectUntakenSaves,
  selectEndsBefore,
  selectTakeable,
  selectWaiting,
  selectOpen,
  selectQueuedStarts,
  selectWaitingForRoom,
  selectOpening,
  selectUntaken,
  selectPrunedBefore,
  selectRecent,
  stored,
};
