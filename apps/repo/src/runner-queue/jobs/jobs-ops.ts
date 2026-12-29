// The jobs aspect's ops (keyed by account ids): enqueue, take, and the answer to a job, with what each does to its sessions. Each
// runs inside the caller's transaction and makes no subrequest.
import type { AgentSize } from "@githost/lib/agent-size";
import { HttpError } from "@githost/lib/http-error";
import type { Cause } from "@githost/lib/causes";
import * as Inbound from "@githost/lib/inbound";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerQueue from "../runner-queue.ts";
import { MAX_KEPT } from "../runner-queue-parse.ts";
import * as SessionsOps from "../sessions/sessions-ops.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";
import * as BootSql from "../boot/boot-sql.ts";
import * as ForgetActor from "../boot/forget-actor.ts";
import * as CodespaceSql from "../codespace/codespace-sql.ts";
import { cannotStart, isHeld } from "../codespace/standing-by.ts";
import * as HeldOps from "../held/held-ops.ts";
import * as HeldSql from "../held/held-sql.ts";
import * as MachineOps from "../machine-ops.ts";
import * as AnswerActor from "./answer-actor.ts";
import * as JobsSql from "./jobs-sql.ts";
import { idleTimeoutOf } from "./idle-timeout.ts";
import * as WorkflowsSql from "../workflows/workflows-sql.ts";
import { WORKFLOWS_UNSAID, workflowKey } from "../runner-queue.ts";
import { workflowJobSpec } from "../runner-queue-parse.ts";

function refuse(type: RunnerQueue.EnqueueRefusal, message: string): never {
  throw new HttpError({ status: 409, type, message });
}

/**
 * A cap reached: refused by name, and logged, so a runner at its cap shows in the logs before its
 * owner asks. The caps are one runner's, one machine's, not a plan's: an
 * owner with more work registers more runners.
 */
function full(
  runner: RunnerQueue.Val,
  type: "jobs-full" | "sessions-full",
  message: string,
): never {
  console.warn(
    JSON.stringify({ event: "runner-queue/" + type, runner: runner.runnerId }),
  );
  return refuse(type, message);
}

/**
 * How long a stop or retire may go unanswered before it's settled as its runner's failure: a
 * container's boot gives up at ten minutes, and githostd's last save is bounded at eight.
 */
const STOP_BOUND_MS = 25 * 60_000;

/** Most stops and retires finished in one pass of a message. */
const ENDS_PAGE = 20;

/** When the ends that waited in a codespace could first be done: it's unlocked, and up; 0 if it never was either. */
const waitedUntil = (row: CodespaceSql.Val | undefined): number =>
  Math.max(row?.unlockedAt ?? 0, row?.upAt ?? 0);

/**
 * A stop or retire not done STOP_BOUND_MS after it was queued fails, as an unanswered one (1 move). A retire in a
 * codespace that's locked or isn't up waits, since only its machine can keep the agent's work, and has that long
 * from when it came up.
 */
function settleOverdue(
  context: Ctx.Context,
  job: JobsSql.JobRow,
  now: number,
): RunnerQueue.QueueSession[] {
  if (job.state === "done") return [];
  const row =
    context.entity.kind === "codespace"
      ? CodespaceSql.select(context.sql)
      : undefined;
  if (
    (job.kind === "retire" || job.kind === "save") &&
    row !== undefined &&
    (row.locked || row.upAt === null || MachineOps.isResting(context))
  )
    return [];
  const since = Math.max(job.createdAt, waitedUntil(row));
  if (now - since < STOP_BOUND_MS) return [];
  return finish(
    context,
    job,
    {
      ok: false,
      error:
        "its runner didn't answer within " +
        String(STOP_BOUND_MS / 60_000) +
        " minutes",
    },
    now,
  );
}

/**
 * `POST /jobs`: queue a job, and move the sessions it's about: a start opens its session
 * (starting), a stop or retire has its session stopping, a fresh both. A runner runs only its own
 * owner's agents. A wake, stop or retire already waiting is the one. A stop or retire is never
 * refused for the jobs waiting: refused, its session would go on running with nobody told. It also
 * cancels what no runner has taken of its session, so a start still in line never starts.
 */
function enqueue(
  context: Ctx.Context,
  body: RunnerQueue.EnqueueBody,
  now: number,
): RunnerQueue.EnqueueAnswer {
  const sql = context.sql;
  const r = context.entity;
  let spec = body.spec;
  if (r.revokedAt !== null)
    return refuse("revoked", "Its computer was removed");
  if (r.ownerId !== body.ownerId)
    return refuse("wrong-owner", "A runner runs only its owner's agents");
  if (r.agentId !== null && r.agentId !== body.agentId)
    return refuse("wrong-agent", "This container is another agent's");
  // A workflow job is no agent's: it comes only by enqueueWorkflow.
  if (spec.kind === "workflow")
    throw new HttpError({
      status: 422,
      type: "contract",
      message: "A workflow job is asked for by repo's dispatch alone",
    });
  // A remove is for a container's home, where a full disk leaves nothing else to free it. On a person's
  // own computer it would let whoever may stop the agent delete files on that person's machine.
  if (spec.kind === "remove" && r.kind !== "container")
    throw new HttpError({
      status: 422,
      type: "not-a-container",
      message:
        "Removing a folder is for an agent's container; on a computer of its owner's, they remove it there",
    });
  // Set only in a machine that's running: any other sets it as it starts, and one started for this alone would run
  // for nothing.
  if (spec.kind === "key") {
    if (!RunnerQueue.isCloud(r.kind))
      return refuse("no-keys-here", "No saved key is set on a computer");
    if (r.machineState !== "Available" && r.machineState !== "Starting")
      return refuse("not-up", "Its machine isn't running");
  }
  // What an agent left on a computer is its person's, and its session's end there saved what it could.
  if (spec.kind === "save" && !RunnerQueue.isCloud(r.kind))
    throw new HttpError({
      status: 422,
      type: "not-githosts",
      message: "Only a machine githost runs is asked to save a folder",
    });
  const ends = spec.kind === "stop" || spec.kind === "retire";
  const opens =
    spec.kind === "start" || spec.kind === "fresh" || spec.kind === "resume";
  // The same session's opening asked again (an answer lost on the way, and its sender's retry): the
  // job it queued, whatever has become of it, so a retry never trips on its own first try. Judged
  // before the limits, which that first try counts toward.
  if (opens) {
    const s = SessionsSql.selectSession(sql, spec.session);
    const opened =
      s?.agentId === body.agentId
        ? JobsSql.selectOpening(sql, spec.session)
        : undefined;
    if (opened !== undefined) return { jobId: opened };
  }
  if (!ends && JobsSql.countOpen(sql) >= JobsSql.MAX_OPEN_JOBS)
    return full(
      r,
      "jobs-full",
      "This runner has " +
        String(JobsSql.MAX_OPEN_JOBS) +
        " jobs waiting, its most: let it catch up, or register another runner",
    );
  const starts = spec.kind === "start" || spec.kind === "resume";
  if (opens) {
    // Refused here, not by the runner, so whoever asks hears it now and a renewed session goes on.
    // Not for githost's own container: its next one boots from githost's image, plugin and all, and
    // the engine counts its spend at the door whatever runs inside. What the last one reported (an
    // older image, say) says nothing about the next, and nobody could act on the refusal.
    if (spec.agent.budget && r.budgets === false && r.kind === "local")
      return refuse(
        "no-plugin",
        "This runner can't keep a budget: it has no githost plugin",
      );
    if (SessionsSql.selectSession(sql, spec.session) !== undefined)
      return refuse("session-exists", "That session exists already");
    const live = SessionsSql.selectLive(sql);
    // One live session per agent (its Account holds the same rule for the agent as a whole).
    const mine = live.find((s) => s.agentId === body.agentId);
    if (starts && mine !== undefined)
      return refuse("busy", "The agent has a live session here");
    if (spec.kind === "fresh" && (mine === undefined || mine.id !== spec.ends))
      return refuse("no-session", "A fresh session ends the agent's live one");
    // Renewing a start no runner took yet: nothing runs to end, so the start goes, as a stop of it
    // would, and the renewal is the agent's start. One a runner took is its runner's to end.
    // One that waits out a month's limit is asleep, its start still to be taken.
    const waiting =
      spec.kind === "fresh" &&
      (mine?.state === "starting" || mine?.state === "asleep")
        ? JobsSql.selectUntaken(sql, mine.id)
        : undefined;
    // Nor is it woken first, as money that came with the renewal would: it would begin a turn as it was, and spend
    // on it, only to be ended (githost#1185).
    if (waiting?.kind === "wake") {
      JobsSql.markDone(
        sql,
        waiting.id,
        { ok: false, error: "renewed before a runner took it" },
        now,
      );
      HeldOps.left(context, waiting.id);
    }
    const untaken =
      waiting !== undefined && waiting.kind !== "wake" ? waiting : undefined;
    if (spec.kind === "fresh" && mine !== undefined && untaken !== undefined) {
      JobsSql.markDone(
        sql,
        untaken.id,
        { ok: false, error: "renewed before a runner took it" },
        now,
      );
      HeldOps.left(context, untaken.id);
      SessionsOps.moveSession(context, mine.id, "ended", now, {
        why: "renewed",
        cause: "renewed",
      });
      const { ends: _ends, ...rest } = spec;
      spec = { ...rest, kind: "start" };
    }
    if (starts && live.length >= SessionsSql.MAX_LIVE_SESSIONS)
      return full(
        r,
        "sessions-full",
        "This runner keeps " +
          String(SessionsSql.MAX_LIVE_SESSIONS) +
          " sessions, its most: retire one, or register another runner",
      );
  } else {
    // A job for the folder of a session this queue has forgotten still finds it: the session is noted
    // again, ended, for the job to name.
    if (
      FOR_FOLDER.has(spec.kind) &&
      SessionsSql.selectSession(sql, spec.session) === undefined
    )
      SessionsSql.insertSession(sql, {
        id: spec.session,
        agentId: body.agentId,
        agentLogin: spec.agent.login.toLowerCase(),
        state: "ended",
        since: now,
        why: "forgotten",
      });
    const s = SessionsSql.selectSession(sql, spec.session);
    if (s === undefined || s.agentId !== body.agentId)
      return refuse("no-session", "No such session for that agent here");
    if (s.state === "ended" && !FOR_FOLDER.has(spec.kind))
      return refuse("ended", "That session has ended");
    // A start that waits out a month's limit starts it: a wake would only ask for the same.
    const opening =
      spec.kind === "wake" ? JobsSql.selectUntaken(sql, s.id) : undefined;
    if (opening !== undefined && OPENS.has(opening.kind))
      return { jobId: opening.id };
    // Each remove is its own, and each key: two for different folders are two jobs.
    const waiting =
      spec.kind === "remove" || spec.kind === "key"
        ? undefined
        : JobsSql.selectWaiting(sql, spec.session, spec.kind);
    if (waiting !== undefined) {
      // Asked again past its bound: it's settled now, and the agent may start again.
      const job = JobsSql.selectJob(sql, waiting);
      if (job !== undefined && ends) settleOverdue(context, job, now);
      // A message can ask for the wake before its Account hears the turn was cut off. Without the
      // reason, the agent is told that a codespace's files went back when they didn't.
      if (spec.cut !== undefined) {
        JobsSql.sayCut(sql, waiting, spec.cut);
        HeldOps.cutWaits(context);
      }
      if (spec.pressed === true) JobsSql.sayPressed(sql, waiting);
      return { jobId: waiting };
    }
    const untaken = ends ? JobsSql.selectUntaken(sql, spec.session) : undefined;
    if (untaken !== undefined) {
      JobsSql.markDone(
        sql,
        untaken.id,
        { ok: false, error: "stopped before a runner took it" },
        now,
      );
      HeldOps.left(context, untaken.id);
      const was = JobsSql.stored(untaken).spec;
      if (was.kind !== "wake") {
        // A resume's conversation is still there to resume.
        SessionsOps.moveSession(context, spec.session, "ended", now, {
          why: spec.kind === "stop" ? "stopped" : "retired",
          cause: spec.kind === "stop" ? "stopped" : "retired",
          nativeId: was.native_id,
        });
        // A renewal's old session is the one still there to stop.
        if (was.ends !== undefined) spec = { ...spec, session: was.ends };
        else if (spec.kind === "stop") return { jobId: untaken.id };
      }
    }
  }
  // Kept for a renewal that fails: the old session goes back as it was (finish).
  if (spec.kind === "fresh" && spec.ends !== undefined) {
    const old = SessionsSql.selectSession(sql, spec.ends);
    spec = {
      ...spec,
      ends_asleep: old?.state === "asleep" ? true : undefined,
    };
  }
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  JobsSql.insertJob(sql, { id, agentId: body.agentId, spec }, now);
  HeldOps.enqueued(
    context,
    { id, agentId: body.agentId, kind: spec.kind, cut: spec.cut },
    now,
  );
  // A container's session asleep, with nothing under way for it and no container up: nothing runs, and its
  // home is as last saved, so it's stopped now. What it hadn't pushed is there still, for its next start or
  // its retire to push (auth's reclaimFolder). Booting a container to stop it could only fail where its home
  // no longer fits its disk (keys-lead's). This rests on `asleep` meaning saved: githostd tells githost a
  // session is asleep only after its save (runner.rs tell_asleep). Anything that ever set a container's
  // session asleep before saving would lose that work here.
  // In a container that's up, githostd still has the session, and refuses its agent another until it has
  // ended this one, so the stop is githostd's to take.
  if (
    RunnerQueue.isCloud(r.kind) &&
    spec.kind === "stop" &&
    !MachineOps.isUp(context) &&
    SessionsSql.selectSession(sql, spec.session)?.state === "asleep" &&
    JobsSql.countOpenFor(sql, spec.session) === 1
  ) {
    const job = JobsSql.selectJob(sql, id);
    if (job !== undefined) finish(context, job, { ok: true }, now);
    return { jobId: id };
  }
  // It works in its folder here again, so nothing in it is left to save.
  if (opens)
    for (const save of JobsSql.selectUntakenSaves(sql, body.agentId))
      JobsSql.markDone(
        sql,
        save,
        { ok: true, why: "the agent works here again" },
        now,
      );
  if (opens)
    SessionsSql.insertSession(sql, {
      id: spec.session,
      agentId: body.agentId,
      agentLogin: spec.agent.login.toLowerCase(),
      state: "starting",
      since: now,
      why: null,
    });
  if (spec.kind === "fresh" && spec.ends !== undefined)
    SessionsOps.moveSession(context, spec.ends, "stopping", now, {
      quiet: true,
    });
  if (ends)
    SessionsOps.moveSession(context, spec.session, "stopping", now, {
      quiet: true,
    });
  return { jobId: id };
}

/** The jobs for an agent's folder here, which outlives its sessions. */
const FOR_FOLDER: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "retire",
  "remove",
  "save",
]);

/** The jobs that open a session. */
const OPENS: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "start",
  "resume",
  "fresh",
]);

/** The jobs that run a session, which a container of another size than its start asked is held back from. */
const RUNS: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "start",
  "resume",
  "fresh",
  "wake",
]);

/**
 * The jobs that wait out a month's limit (limitWaiting). A renewal doesn't: the session it would end is
 * there to go on, and says so.
 */
const WAITS: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "start",
  "resume",
  "wake",
]);

/**
 * Whether only what ends something is handed: a codespace that isn't standing by, or where nobody is signed
 * in, or a container nothing else has been let start in (boot-actor.ts receiveAsk), or a computer where no
 * agent can start now, whose starts wait here rather than fail there (githost#639).
 */
const endsOnly = (context: Ctx.Context): boolean =>
  isHeld(context) ||
  cannotStart(context) !== null ||
  (RunnerQueue.isCloud(context.entity.kind) && BootSql.isEndsOnly(context.sql));

/** How long a job waits for a container of its size before the one running takes it anyway. */
const RESIZE_WAIT_MS = 3 * 60_000;

/** Most jobs one push hands at once; the rest go at the next answer, which offers again. */
const PUSH_BURST = 8;

/**
 * Whether `next` is held back from the container asking, so it ends and the next one starts at the
 * size its agent's start asked (audit #35, size-restart): the container says a size (`size`), and it
 * isn't the runner's; the job runs a session; nothing runs there now; and the job hasn't waited
 * RESIZE_WAIT_MS. With nothing to take and nothing running, githostd ends its container, and the boot
 * that the queued job asks for starts one at the runner's size (the engine's kv, set at each boot).
 * Past the wait, or with a session running, the container takes it at the size it has, and the size
 * applies at its next start.
 */
function resizing(
  context: Ctx.Context,
  next: JobsSql.JobRow,
  now: number,
  size: AgentSize | undefined,
): boolean {
  const want = context.entity.size;
  return (
    // A codespace's new size waits for its person to stop it: nobody else ends their machine.
    context.entity.kind === "container" &&
    size !== undefined &&
    want !== null &&
    want !== size &&
    RUNS.has(next.kind) &&
    JobsSql.busy(context.sql) === 0 &&
    now - next.createdAt < RESIZE_WAIT_MS
  );
}

/**
 * How a job is handed: `take` leases it LEASE_MS and offers it again when that lapses; `push` holds it
 * while connected. A take answered once the runner's socket is open (`connected`) holds it as a push
 * does, since from then on a lapse is a failure.
 */
type HandMode =
  | {
      readonly kind: "take";
      readonly size?: AgentSize | undefined;
      readonly connected: boolean;
    }
  | {
      readonly kind: "push";
      /** What runs or is held, counted once for the burst (JobsSql.busy) and added to as it's handed. */
      readonly busy: number;
    };

/** A start handed over this long after it was asked for says when that was: "tonight" may have passed (githost#1156). */
const LATE_MS = 3_600_000;

/**
 * A job as its runner is handed it, first or again: what was asked, with what's decided only now, its
 * machine's idle timeout (idle-timeout.ts).
 */
function handed(
  j: JobsSql.JobRow,
  until: number,
  now: number,
): RunnerQueue.Job {
  const spec = JobsSql.stored(j).spec;
  const idle = idleTimeoutOf(spec);
  return {
    ...spec,
    ...(idle === undefined ? {} : { idle_timeout_minutes: idle }),
    ...(spec.lasts === true && now - j.createdAt >= LATE_MS
      ? { asked_at: new Date(j.createdAt).toISOString() }
      : {}),
    id: j.id,
    lease_until: until,
  };
}

/**
 * The next job for the runner, leased, or undefined: take's and the socket's one path, so what holds
 * for one holds for the other. Dead leases fail first, as the runner's answer would: one lapsed
 * MAX_TRIES times or SILENT_MS past, and under `push` any lease past its hold (SILENT_MS from when it
 * was handed), since a pushed job is never offered twice by a lapse. A start or wake waits while the
 * running sessions fill the capacity, without holding up other jobs. A start, resume or renewal whose
 * session has ended meanwhile is never run (audit #35, stale-opening): stopped past its bound while a
 * container held the job, which went back in line when that container ended, it would end the agent's
 * live session for one that can't start. Done quietly, as its session's end was told.
 */
function hand(
  context: Ctx.Context,
  now: number,
  mode: HandMode,
): RunnerQueue.Job | undefined {
  const sql = context.sql;
  if (context.entity.revokedAt !== null) return undefined;
  const held = mode.kind === "push" || mode.connected;
  failDead(context, now, held);
  const room =
    context.entity.capacity -
    (mode.kind === "push" ? mode.busy : JobsSql.busy(sql));
  const onlyEnds = endsOnly(context);
  let next = JobsSql.selectNext(sql, now, room, onlyEnds);
  while (
    next !== undefined &&
    OPENS.has(next.kind) &&
    SessionsSql.selectSession(sql, next.session)?.state === "ended"
  ) {
    JobsSql.markDone(
      sql,
      next.id,
      { ok: false, error: "its session ended before a runner ran it" },
      now,
    );
    HeldOps.left(context, next.id);
    next = JobsSql.selectNext(sql, now, room, onlyEnds);
  }
  if (next === undefined) return undefined;
  if (mode.kind === "take" && resizing(context, next, now, mode.size))
    return undefined;
  const until = now + (held ? JobsSql.SILENT_MS : JobsSql.LEASE_MS);
  const leased = JobsSql.lease(sql, next.seq, until);
  HeldOps.left(context, leased.id);
  // A wake takes its place now: the runner is starting it.
  if (
    leased.kind === "wake" &&
    SessionsSql.selectSession(sql, leased.session)?.state === "asleep"
  )
    SessionsOps.moveSession(context, leased.session, "running", now);
  return handed(leased, until, now);
}

/**
 * Leases that won't be answered, failed as the runner's answer would (at most 20 a call): lapsed for
 * the last time or SILENT_MS past; with `held`, any lapsed one (a pushed job's hold is SILENT_MS).
 */
function failDead(context: Ctx.Context, now: number, held: boolean): void {
  const dead = held
    ? JobsSql.selectLapsed(context.sql, now)
    : JobsSql.selectDead(context.sql, now);
  for (const j of dead)
    finish(
      context,
      j,
      {
        ok: false,
        error:
          !held && j.tries >= JobsSql.MAX_TRIES
            ? "not acknowledged after " + String(JobsSql.MAX_TRIES) + " leases"
            : "its runner took it and never answered",
      },
      now,
    );
}

/** `POST /jobs/take`: the next job, or null (`hand`). `connected`: the runner's socket is open too. */
function take(
  context: Ctx.Context,
  now: number,
  connected: boolean,
  size?: AgentSize,
): RunnerQueue.TakeAnswer {
  return { job: hand(context, now, { kind: "take", size, connected }) ?? null };
}

/**
 * What a self-hosted runner's socket is handed now: the jobs it already holds (pushed before, not yet
 * answered: it may have restarted and lost them, and ignores one it's running), then new ones while
 * there's room, PUSH_BURST at most. `again` false on a push after an answer, when what it holds it has.
 * A removed runner is handed nothing, not even what it held: those are handed again by renewHeld, not
 * `hand`, so they're refused here as `hand` refuses new ones.
 */
function push(
  context: Ctx.Context,
  now: number,
  again: boolean,
): RunnerQueue.Job[] {
  if (context.entity.revokedAt !== null) return [];
  const jobs: RunnerQueue.Job[] = again
    ? JobsSql.renewHeld(context.sql, now, now + JobsSql.SILENT_MS).map((j) =>
        handed(j, j.leaseUntil ?? now, now),
      )
    : [];
  // Counted once, not for each job handed: it reads every session running. Each job that takes or keeps a
  // place is counted as it's handed (a wake of a session already running is counted too, which only leaves
  // the burst a place short: the next offer counts again).
  let busy = JobsSql.busy(context.sql);
  for (let i = 0; i < PUSH_BURST; i++) {
    const job = hand(context, now, { kind: "push", busy });
    if (job === undefined) break;
    if (
      JobsSql.NEEDS_ROOM.includes(job.kind) ||
      JobsSql.KEEPS_PLACE.includes(job.kind)
    )
      busy++;
    jobs.push(job);
  }
  return jobs;
}

/**
 * `POST /ended` from a container: what its githostd had taken is offered again (JobsSql.releaseHeld).
 * A wake took its session's place as it was taken; the session goes back to waiting for it, quietly,
 * since to its agent it's still being woken. How many jobs there were.
 */
function releaseHeld(context: Ctx.Context, now: number): number {
  let again = 0;
  for (const j of JobsSql.releaseHeld(context.sql))
    // A stop is done: the container that ended has stopped its session. Queued again, it would only
    // boot another container, maybe into the same full disk. A retire goes again, for its folder.
    if (j.kind === "stop") finish(context, j, { ok: true }, now);
    // The next container starts with it, and isn't started for it.
    else if (j.kind === "key") finish(context, j, { ok: false }, now);
    else {
      if (j.kind === "wake")
        SessionsOps.moveSession(context, j.session, "asleep", now, {
          quiet: true,
        });
      again++;
    }
  for (const j of JobsSql.selectKeys(context.sql))
    finish(context, j, { ok: false }, now);
  // One its person held as they stopped it was the container's until now: its agent is told it waits.
  if (JobsSql.selectHeldStarts(context.sql).length > 0)
    HeldOps.queueSweep(context);
  return again;
}

/**
 * A self-hosted runner lost (link-actor.ts): what it held goes back in line, to be handed when it
 * returns. Unlike a container's end, a stop isn't done by it: the computer may still be running the
 * session, so the stop waits for it, bounded as every stop is. A wake took its session's place as it
 * was handed, and told its agent it runs: the caller puts that session to sleep, and says so. A workflow
 * job never waits in line for a computer that's offline: it's dropped, and githost's CI pump sends it
 * elsewhere (githost#463).
 */
function requeueHeld(context: Ctx.Context, now: number): void {
  for (const j of JobsSql.releaseHeld(context.sql))
    if (j.kind === "workflow")
      finish(
        context,
        j,
        { ok: false, error: "its computer went offline" },
        now,
      );
}

/**
 * How long a workflow job is held for the computer it was handed to before it's failed as never
 * answered: a job runs six hours at most (GitHub's limit, and the pump's), with time to take it.
 */
const WORKFLOW_HOLD_MS = 6 * 3_600_000 + JobsSql.SILENT_MS;

/** Why a computer takes no workflow jobs, as it last said; WORKFLOWS_UNSAID when it never said. */
function workflowsRefused(r: RunnerQueue.Val): string | null {
  return r.workflowsRefused ?? (r.os === null ? WORKFLOWS_UNSAID : null);
}

/**
 * `POST /jobs` for a workflow job (githost#463), from repo's CI pump: taken only by a computer that's
 * connected (`online`, its socket open and heard), that its person offered for this repository, and whose
 * githostd last said it can run one. Taken, it's leased at once for WORKFLOW_HOLD_MS and returned for its
 * socket, never queued: a workflow job never waits for a computer. The same job asked again while one is
 * held is the one, handed nothing new (`job` undefined). Each refusal queues nothing:
 * - 403 `workflows-not-offered`: the repository isn't on its list, or it's removed, or a container;
 * - 409 `runner-offline`: no socket is open;
 * - 403 `workflows-refused`: githostd said it can't run jobs (its words), or never said.
 */
function enqueueWorkflow(
  context: Ctx.Context,
  body: RunnerQueue.WorkflowEnqueueBody,
  now: number,
  online: boolean,
): RunnerQueue.EnqueueAnswer & { readonly job: RunnerQueue.Job | undefined } {
  const sql = context.sql;
  const r = context.entity;
  const repoId = Number(body.spec.workflow.repo_id);
  if (
    r.revokedAt !== null ||
    r.kind === "container" ||
    WorkflowsSql.selectRepo(sql, repoId) === undefined
  )
    throw new HttpError({
      status: 403,
      type: "workflows-not-offered",
      message: "This computer isn't offered for that repository's workflows",
    });
  if (!online)
    throw new HttpError({
      status: 409,
      type: "runner-offline",
      message: "This computer is offline",
    });
  const refused = workflowsRefused(r);
  if (refused !== null)
    throw new HttpError({
      status: 403,
      type: "workflows-refused",
      message: refused,
    });
  const key = workflowKey(body.spec.workflow);
  const held = JobsSql.selectWaiting(sql, key, "workflow");
  if (held !== undefined) return { jobId: held, job: undefined };
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const inserted = JobsSql.insertJob(
    sql,
    { id, agentId: 0, spec: workflowJobSpec(body) },
    now,
  );
  const until = now + WORKFLOW_HOLD_MS;
  return {
    jobId: id,
    job: handed(JobsSql.lease(sql, inserted.seq, until), until, now),
  };
}

const failed = (result: RunnerQueue.JobResult): string =>
  "failed: " + (result.error ?? "the runner couldn't start it");

/** A failed answer's move: its words, and its cause as the runner named it, or `otherwise`. */
const failedAs = (
  result: RunnerQueue.JobResult,
  otherwise: Cause = "start-failed",
): { readonly why: string; readonly cause: Cause } => ({
  why: failed(result),
  cause: result.cause ?? otherwise,
});

/**
 * What the runner kept of an ended session's work, with a failed save of its folder added when some
 * of the work is only in that folder: then it goes with the container. A failed save of a folder
 * whose work was all pushed loses nothing, and isn't said.
 */
function leftOf(
  result: RunnerQueue.JobResult,
): readonly RunnerQueue.KeptWork[] | undefined {
  const { kept, save_failed } = result;
  if (
    kept === undefined ||
    save_failed === undefined ||
    !kept.some(
      (k) =>
        k.result === "failed" ||
        k.result === "skipped" ||
        k.left_out !== undefined,
    )
  )
    return kept;
  // First: a move too big for a message loses its last entries (outbox-actor.ts).
  return [
    { repo: Inbound.WHOLE_FOLDER, result: "failed", notes: [save_failed] },
    ...kept.slice(0, MAX_KEPT - 1),
  ];
}

/**
 * What a job's answer does to its sessions. `up`: the machine it was for is known to be there; false
 * when githost gave up on one that never came.
 */
function finish(
  context: Ctx.Context,
  j: JobsSql.JobRow,
  result: RunnerQueue.JobResult,
  now: number,
  up = true,
): RunnerQueue.QueueSession[] {
  const sql = context.sql;
  JobsSql.markDone(sql, j.id, result, now);
  HeldOps.left(context, j.id);
  const spec = JobsSql.stored(j).spec;
  const move = SessionsOps.moveSession;
  const opts = {
    nativeId: result.native_id,
    workdir: result.workdir,
    remoteControlUrl: result.remote_control_url,
  };
  const moved: (RunnerQueue.QueueSession | undefined)[] = [];
  switch (j.kind) {
    case "resume":
      // Running either way: resumed, or fresh in its folder; the agent's record hears which.
      moved.push(
        result.ok
          ? move(context, j.session, "running", now, {
              ...opts,
              why:
                result.resumed === true
                  ? "resumed"
                  : "fresh: " + (result.why ?? "the runner started it fresh"),
            })
          : move(context, j.session, "ended", now, failedAs(result)),
      );
      break;
    case "start":
      moved.push(
        result.ok
          ? move(context, j.session, "running", now, opts)
          : move(context, j.session, "ended", now, failedAs(result)),
      );
      break;
    case "wake":
      // A wake that failed leaves the session asleep, to be woken again. Its why tells that from a
      // session that just went to sleep, whose Inbox wakes it at once for what waits. One that failed
      // before any runner took it (its container couldn't start, or never asked for it) left the
      // session asleep all along, which a move doesn't tell: it's said to sleep for that why instead.
      moved.push(
        result.ok
          ? move(context, j.session, "running", now, opts)
          : (move(context, j.session, "asleep", now, {
              ...opts,
              ...failedAs(result, "wake-refused"),
            }) ??
              SessionsOps.saySleepsWhy(
                context,
                j.session,
                failed(result),
                now,
                true,
                result.cause ?? "wake-refused",
              )),
      );
      break;
    case "fresh":
      // The old session is renewed only once its runner says it ended it, or that it wasn't there.
      // Without that (no answer, a lapsed lease, a boot given up, or a failure before the end), it
      // may still run: it goes back, from the stopping its renewal put it in, to what it was. Taken as
      // renewed, a session still running would be lost to its agent, which goes on working where
      // nobody can reach it. Asleep when its machine isn't known to be up: with no machine there's no
      // report, so nothing would ever correct a running. Either is settled by the runner's next
      // report, if there is one.
      // The new one settles first: an agent has one live session, so the old one goes back only
      // once the new one has ended.
      const renewed =
        spec.ends !== undefined && (result.ok || result.ended !== undefined);
      if (spec.ends !== undefined && renewed)
        moved.push(
          move(context, spec.ends, "ended", now, {
            why: "renewed",
            cause: "renewed",
            kept:
              result.ended?.kind === "ended" ? result.ended.kept : result.kept,
          }),
        );
      moved.push(
        result.ok
          ? move(context, j.session, "running", now, {
              ...opts,
              // Restarted to go on with the conversation it ended (githost#888): whether it did, as a resume says.
              ...(spec.resumes === undefined
                ? {}
                : {
                    why:
                      result.resumed === true
                        ? "resumed"
                        : "fresh: " +
                          (result.why ??
                            "the githost-runner there is too old to go on with a conversation it ends"),
                  }),
            })
          : move(context, j.session, "ended", now, failedAs(result)),
      );
      // Unless a stop for it waits: that one settles it. Its own wake may wait too, at a month's limit.
      if (
        spec.ends !== undefined &&
        !renewed &&
        !JobsSql.isEnding(sql, spec.ends)
      )
        moved.push(
          move(
            context,
            spec.ends,
            up && spec.ends_asleep !== true ? "running" : "asleep",
            now,
            { unstop: true, why: Inbound.NOT_RENEWED },
          ),
        );
      break;
    case "stop":
      moved.push(
        move(context, j.session, "ended", now, {
          // Given up on, or failed there: it may still be running, so it isn't said to be stopped.
          // The runner is told to stop it when it next reports it (reconcile).
          why: result.ok
            ? "stopped"
            : "stopped, not confirmed: " +
              (result.error ?? "the runner couldn't stop it"),
          cause: result.ok ? (result.cause ?? "stopped") : "stop-unconfirmed",
          kept: leftOf(result),
        }),
      );
      break;
    case "open":
      // Its machine is up for a visit; its session stays as it was, asleep.
      break;
    case "workflow":
      // No session: the job's own result reaches githost from githostd's reports to the repository.
      break;
    case "remove":
      // No session moves: whoever asked hears how it went, and the agent too.
      AnswerActor.queueAnswer(context, j, result, now);
      break;
    case "key":
      // The one place its agent hears of it, whatever became of the job.
      AnswerActor.queueKeyAnswer(context, j, result, now);
      break;
    case "save":
      // No session moves, and its folder stays: the agent's Account hears what became of what was left in it.
      SessionsOps.tellSaved(
        context,
        j.session,
        {
          kept: leftOf(result),
          work:
            context.entity.kind === "codespace" &&
            context.entity.revokedAt !== null
              ? "gone"
              : (result.work ?? (result.ok ? "saved" : "later")),
        },
        now,
      );
      break;
    case "retire": {
      const codespace = context.entity.kind === "codespace";
      const gone = codespace && context.entity.revokedAt !== null;
      const ran =
        (SessionsSql.selectSession(sql, j.session)?.nativeId ?? null) !== null;
      const said = {
        kept: leftOf(result),
        cause: "retired" as const,
        why: result.ok
          ? "retired" +
            // It ran there, and its folder has gone: a disk put back as it was before, or a person's own doing.
            (codespace && result.work === "none" && ran
              ? "; its folder wasn't in its codespace any more"
              : "")
          : gone
            ? "retired; its codespace was deleted"
            : "retired; its folder was kept: " +
              (result.error ?? "the runner couldn't keep its work"),
        work: !RunnerQueue.isCloud(context.entity.kind)
          ? undefined
          : gone
            ? ("gone" as const)
            : (result.work ?? (result.ok ? "saved" : "later")),
      };
      const after = move(context, j.session, "ended", now, said);
      // A computer's keeps its folder for its person, and its agent waits for no word of it.
      if (after === undefined && RunnerQueue.isCloud(context.entity.kind))
        SessionsOps.tellRetired(context, j.session, said, now);
      moved.push(after);
      if (result.ok) SessionsSql.removeFolder(sql, j.agentLogin);
      // The container was the agent's alone, and goes with it. A codespace is its person's.
      // What couldn't be saved is there alone, until the agent's account says it may go (DELETE /left).
      if (context.entity.kind === "container" && result.ok)
        ForgetActor.queueForget(context, now);
      break;
    }
  }
  JobsSql.pruneDone(sql, j.seq);
  SessionsSql.pruneEnded(sql, now);
  return moved.filter((m): m is RunnerQueue.QueueSession => m !== undefined);
}

/**
 * `POST /jobs/:id/ack`: the runner's answer. 404 when the job isn't this runner's; an answer to a
 * job already done changes nothing (a retried ack).
 */
function ack(
  context: Ctx.Context,
  id: string,
  result: RunnerQueue.JobResult,
  now: number,
): RunnerQueue.AckAnswer {
  const j = JobsSql.selectJob(context.sql, id);
  if (j === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such job here",
    });
  if (j.state !== "done") finish(context, j, result, now);
  const after = JobsSql.selectJob(context.sql, id);
  if (after === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such job here",
    });
  return { job: JobsSql.stored(after) };
}

/**
 * The jobs waiting to be taken fail with `why`, as the runner's own answer would: nothing will come
 * for them (boot-actor.ts). At most TAKEABLE a call. `nothingRuns`: the container isn't up, so a stop is done
 * already. A retire isn't: nobody kept its work, unless its folder went once that was done (`forgotten`). In a codespace it waits for the next start, as the disk has it still.
 */
function failWaiting(
  context: Ctx.Context,
  why: string,
  nothingRuns: boolean,
  now: number,
  /** Why, as a key of lib's causes table, where it's known; each job's kind's own otherwise. */
  cause?: Cause,
  forgotten = false,
): void {
  const held = endsOnly(context);
  const waits = context.entity.kind === "codespace";
  for (const job of JobsSql.selectTakeable(context.sql, now)) {
    // Held, it waits for its person or its account's limit, and not for the container that didn't come.
    if (held && RUNS.has(job.kind)) continue;
    if (waits && (job.kind === "retire" || job.kind === "save")) continue;
    finish(
      context,
      job,
      nothingRuns && job.kind === "stop"
        ? { ok: true }
        : forgotten && job.kind === "retire"
          ? { ok: true, work: "none" }
          : { ok: false, error: why, cause },
      now,
      false,
    );
  }
}

/** The jobs that end something there, or save what one left. No limit holds one up. */
const ENDS: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "stop",
  "retire",
  "remove",
  "save",
]);

/**
 * The jobs waiting past seq `after` hear that a limit of the account's for the month, `cause`, holds them. What
 * would run a session stays queued, and the session sleeps, saying why. Anything else that would start the
 * machine is refused, and what ends something waits for its turn there. At most TAKEABLE a call: the seq to go
 * on from, or undefined once all have heard.
 */
function limitWaiting(
  context: Ctx.Context,
  why: string,
  cause: Cause,
  now: number,
  after = 0,
): number | undefined {
  const held = isHeld(context);
  const jobs = JobsSql.selectTakeable(context.sql, now, after);
  for (const job of jobs) {
    if (ENDS.has(job.kind) || (held && RUNS.has(job.kind))) continue;
    if (!WAITS.has(job.kind)) {
      finish(context, job, { ok: false, error: why, cause }, now, false);
      continue;
    }
    const said = "failed: " + why;
    // A start that never ran sleeps from here, and one asleep already says why it goes on.
    if (
      SessionsOps.moveSession(context, job.session, "asleep", now, {
        why: said,
        cause,
      }) === undefined
    )
      SessionsOps.saySleepsWhy(context, job.session, said, now, false, cause);
  }
  return jobs.length < JobsSql.TAKEABLE ? undefined : jobs.at(-1)?.seq;
}

/** The stops waiting to be taken are done: their machine is off, so what they'd stop has ended. */
function stopsDone(context: Ctx.Context, now: number): boolean {
  const stops = JobsSql.selectQueuedStops(context.sql, ENDS_PAGE);
  for (const job of stops) finish(context, job, { ok: true }, now, false);
  return stops.length === ENDS_PAGE;
}

/**
 * STOP_BOUND_MS after a codespace is unlocked or comes up: the next page of the ends that waited for that, and
 * weren't done since, fail as unanswered ones. Whether there may be more. Locked or down since, they wait on, and
 * the next time it's up sees to them.
 */
function settleWaited(context: Ctx.Context, now: number): boolean {
  const row = CodespaceSql.select(context.sql);
  const at = waitedUntil(row);
  if (row === undefined || row.locked || at === 0) return false;
  if (now - at < STOP_BOUND_MS) return false;
  // Down again, or not up yet: they wait for its githostd, and have their bound from when it asks for work.
  if (row.upAt === null || MachineOps.isResting(context)) return false;
  const waited = JobsSql.selectEndsBefore(context.sql, at, ENDS_PAGE);
  for (const job of waited) settleOverdue(context, job, now);
  return waited.length === ENDS_PAGE;
}

/** A job no runner took fails with `why`, as the runner's own answer would (untaken-actor.ts). */
function failUntaken(
  context: Ctx.Context,
  job: JobsSql.JobRow,
  why: string,
  now: number,
): void {
  finish(context, job, { ok: false, error: why }, now, false);
}

/**
 * `POST /jobs/:jobId/stands`: whether a start that waited for its computer is still wanted, as its agent's Account
 * says (githost#1156). Wanted, it's in line again; unless the computer has gone again, when it waits on, and is asked
 * about once that's back. Not wanted, it ends as one that couldn't start does, and a renewal's old session goes back
 * to what it was. One that isn't waiting so any more (stopped, or answered before) is left as it is. False: it isn't
 * a job of `agentId`'s here.
 */
function stands(
  context: Ctx.Context,
  id: string,
  agentId: number,
  body: RunnerQueue.StandsBody,
  now: number,
): boolean {
  const { sql, entity } = context;
  const job = JobsSql.selectJob(sql, id);
  if (job?.agentId !== agentId) return false;
  if (entity.kind !== "local" || !JobsSql.isWaitingSo(sql, id)) return true;
  if (!body.stands)
    finish(
      context,
      job,
      { ok: false, error: "called off: " + body.why, cause: "called-off" },
      now,
      false,
    );
  else if (HeldSql.selectState(sql) !== "offline" && JobsSql.letJobGo(sql, id))
    HeldOps.queueSweep(context);
  return true;
}

/**
 * `POST /sessions/stop`: the runner's owner stops every session it runs, as removing its computer asks
 * first (githost#245). Each is a stop as an agent's own would be (its work pushed, then ended), queued
 * as `by` asked it, and told to its agent's Account as stopping now, with who asked: that Account
 * didn't. One already stopping is left to its stop. Bounded by the sessions a runner keeps
 * (MAX_LIVE_SESSIONS). The stops' jobs, for their bounds (unanswered-actor.ts). With `only`, those agents' alone:
 * whom somebody taken off the computer's list started there (githost#1037).
 */
function stopAll(
  context: Ctx.Context,
  by: { readonly id: number; readonly login: string },
  now: number,
  only?: ReadonlySet<number>,
): RunnerQueue.StopSessionsAnswer & { readonly jobs: readonly string[] } {
  const r = context.entity;
  if (r.revokedAt !== null)
    return refuse("revoked", "Its computer was removed");
  const jobs: string[] = [];
  for (const s of SessionsSql.selectLive(context.sql)) {
    if (s.state === "stopping") continue;
    if (only !== undefined && !only.has(s.agentId)) continue;
    const agent = JobsSql.selectAgent(context.sql, s.id);
    if (agent === undefined) continue;
    const queued = enqueue(
      context,
      {
        spec: { kind: "stop", agent, session: s.id, by: by.login },
        agentId: s.agentId,
        ownerId: r.ownerId,
      },
      now,
    );
    SessionsOps.tellStopping(context, s.id, by.id, now);
    jobs.push(queued.jobId);
  }
  return { stopped: jobs.length, jobs };
}

export {
  ENDS,
  endsOnly,
  STOP_BOUND_MS,
  WORKFLOW_HOLD_MS,
  ack,
  enqueue,
  enqueueWorkflow,
  failDead,
  failUntaken,
  failWaiting,
  limitWaiting,
  releaseHeld,
  requeueHeld,
  push,
  settleOverdue,
  settleWaited,
  stopsDone,
  stands,
  stopAll,
  take,
  workflowsRefused,
};
