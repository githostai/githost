// The held aspect's ops (program#474): a start held on the runner's person, or its organization, says so wherever they look.
// A person's own codespace holds its starts while githost-runner isn't standing by or nobody is signed in to Claude there, and while it's still being set up (standing-by.ts); a computer, a person's own
// or an organization's (githost#763), while it's offline, or while no agent can start there (githost#639). Either
// holds those that need room while it runs as many as it may, which is nobody's to answer, as a setup isn't. A Stop of a codespace holds what was under way there, a start at a time (jobs' held_at). Each queued start held so is told to its agent's Account as an ask of its owner
// (auth's setMachineAsk), told again when the reason changes, and cleared once it's taken or ends.
//
// `note` runs after every request and every alarm (runner-queue-domain.ts), so no change in what holds
// the runner is missed; when it changes, the sweep (held-actor.ts) holds or releases every queued start
// for it. A start enqueued, taken or ended is held or released where that happens (jobs-ops.ts). The
// telling is the send's (held-actor.ts), a page at a time.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import {
  cannotStart,
  heldBy,
  isEnding,
  isSettingUp,
  shutFor,
} from "../codespace/standing-by.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";
import * as LinkOps from "../link/link-ops.ts";
import * as MachineOps from "../machine-ops.ts";
import * as StandsActor from "../jobs/stands-actor.ts";
import * as HeldSql from "./held-sql.ts";

/** A computer that reported this recently is in touch, as untaken-actor.ts counts it. */
const IN_TOUCH_MS = 5 * 60_000;

/**
 * Whether a start or a wake waits for room now: the runner runs as many as it may, and one is in line for a place.
 * Nothing is read where nothing was written since the last look, nor by a request that only reads (`look` false),
 * which goes by what was last noted. Otherwise the open jobs up to the first in line, and where there is one, the
 * sessions running, up to its capacity.
 */
function waitsForRoom(context: Ctx.Context, look: boolean): boolean {
  const { sql, held, entity } = context;
  if (!look) return stateOf(context) === "full";
  const changes = SessionsSql.changes(sql);
  if (held.full?.changes === changes) return held.full.waits;
  const waits =
    JobsSql.selectWaitingForRoom(sql, 1).length > 0 &&
    JobsSql.isFull(sql, entity.capacity);
  held.full = { waits, changes };
  return waits;
}

/** Whether it's a codespace whose machine isn't up, nor going down: a start there would start it. */
const isAsleep = ({ entity }: Ctx.Context): boolean =>
  entity.kind === "codespace" &&
  (entity.machineState === null || MachineOps.isDown(entity.machineState));

/** Whether a limit for the month keeps it asleep, as held_state has it: read once an object, then kept. */
function limitedOf(context: Ctx.Context): boolean | null {
  const { held, sql } = context;
  if (held.limited === undefined) held.limited = HeldSql.selectLimited(sql);
  return held.limited;
}

function setLimited(context: Ctx.Context, limited: boolean | null): void {
  if (limitedOf(context) === limited) return;
  HeldSql.setLimited(context.sql, limited);
  context.held.limited = limited;
}

/**
 * What holds the runner's starts on its owner now (a few R): the most pressing of a codespace's reasons,
 * or a computer out of touch, or where no agent can start now (githost#639), or that it's full. A limit for the month that keeps the codespace asleep comes before what its person would do in it (githost#163). An organization's computer holds them on the organization, so every list
 * says what they wait for and nobody is told it's theirs to answer (githost#763). Nothing for an agent's
 * container, which githost boots.
 */
function reasonNow(
  context: Ctx.Context,
  now: number,
  look: boolean,
): HeldSql.RunnerReason | null {
  const { kind, seenAt, revokedAt, leftHow } = context.entity;
  if (revokedAt !== null) return null;
  if (kind === "codespace") {
    // Before any other: nothing they'd do there opens one that's shut to them (githost#851).
    const shut = shutFor(context);
    if (shut !== null) return shut;
    const waits = heldBy(context);
    // What they'd do there needs it up, and a limit keeps it asleep (githost#163).
    if (waits.length > 0 && isAsleep(context) && limitedOf(context) === true)
      return "limit";
    if (waits.includes("not-standing-by")) return "runner";
    if (waits.includes("sign-in")) return "sign-in";
    const room = waitsForRoom(context, look);
    // Going down since it was locked, it's neither its setup nor room that a start waits for.
    if (isEnding(context)) return null;
    if (!isAsleep(context) && isSettingUp(context)) return "setup";
    return room ? "full" : null;
  }
  if (kind !== "local") return null;
  const inTouch =
    LinkOps.online(context, now) ||
    // Stopped by its person, it said so as it left: nothing there takes a start until it's run again (githost#200).
    (leftHow !== "shutdown" &&
      (now - context.held.runnerAt < IN_TOUCH_MS ||
        (seenAt !== null && now - seenAt < IN_TOUCH_MS)));
  if (!inTouch) return "offline";
  return cannotStart(context) ?? (waitsForRoom(context, look) ? "full" : null);
}

/**
 * What holds the runner's starts, as held_state has it: read once an object, then kept. The first read
 * also finds a send an earlier object left untold, if it stopped before queuing it (2 R at most).
 */
function stateOf(context: Ctx.Context): HeldSql.RunnerReason | null {
  const { held, sql } = context;
  if (held.reason === undefined) {
    held.reason = HeldSql.selectState(sql);
    if (HeldSql.anyUntold(sql)) held.untold = true;
  }
  return held.reason;
}

/**
 * In the caller's transaction, after every request and alarm: what holds the runner's starts, as it stands
 * now. When that changed it's written, and the sweep queued to hold or release every queued start for it
 * (`sweep`), so no request writes more than a row for it however many wait. The send is queued for any
 * start held or released here. A runner whose hold didn't change reads nothing here, beside what a
 * codespace's reasons read (its own row), and what `waitsForRoom` does.
 */
function note(context: Ctx.Context, now: number, read: boolean): void {
  const { sql, held } = context;
  const reason = reasonNow(context, now, !read);
  const changed = reason !== stateOf(context);
  if (changed) {
    HeldSql.setState(sql, reason);
    held.reason = reason;
    queueSweep(context);
  }
  if (!read) lookAtLimit(context, reason);
  // Told once the sweep has them right, and it's known whether a limit comes first.
  if (!held.untold || changed || held.limit === "asking") return;
  held.untold = false;
  QueueSql.ensure(
    sql,
    { type: "held/send" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * In the caller's transaction: whether a limit for the month keeps the codespace asleep is asked of its owner's
 * Tenant (`held/limit`) where a start is held there for its person, once each time it sleeps and for each start held
 * since: nothing else would ask, since a start held so asks for no machine. Up, what was answered is over. Reads a
 * row, and only where a start may have been held since the last look.
 */
function lookAtLimit(
  context: Ctx.Context,
  reason: HeldSql.RunnerReason | null,
): void {
  const { held, sql, entity } = context;
  if (entity.kind !== "codespace") return;
  if (!isAsleep(context)) {
    setLimited(context, null);
    held.limit = "look";
    return;
  }
  if (
    held.limit !== "look" ||
    (reason !== "runner" && reason !== "sign-in") ||
    limitedOf(context) !== null
  )
    return;
  held.limit = "none";
  if (!HeldSql.anyHeld(sql)) return;
  held.limit = "asking";
  QueueSql.ensure(
    sql,
    { type: "held/limit" },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

/**
 * Its Tenant has refused the codespace its start, for a limit: what's held there is held for that from now, though
 * the last answer let it start. In the caller's transaction.
 */
function limited(context: Ctx.Context): void {
  if (isAsleep(context)) setLimited(context, true);
}

/** The limit was raised, or the month turned: what holds the starts is what did before. In the caller's transaction. */
function lifted(context: Ctx.Context): void {
  context.held.lifts++;
  if (limitedOf(context) === true) setLimited(context, false);
}

/** Its Tenant answered `held/limit`, asked when `lifts` was as given: the starts are told. In the caller's transaction. */
function answered(
  context: Ctx.Context,
  refused: boolean,
  lifts: number,
  now: number,
): void {
  context.held.limit = "none";
  if (isAsleep(context))
    setLimited(context, refused && lifts === context.held.lifts);
  note(context, now, false);
}

/** In the caller's transaction: what holds the starts changed, so each is told of it (`sweep`). */
function queueSweep(context: Ctx.Context): void {
  QueueSql.ensure(
    context.sql,
    { type: "held/sweep" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * The sweep, in its own transaction: every queued start held for what holds the runner now; when nothing
 * does, those its person's Stop holds are held for that, and every other released. While it's full, those that
 * need room are held for that, beside those a Stop holds; while it's being set up, all but those. Then the send queued for
 * what changed. Bounded by the runner's open jobs (MAX_OPEN_JOBS).
 *
 * On a computer nothing is stopped so: what's held a job at a time there is what a person asked for while it was out
 * of touch (githost#1156). Back, those say they wait for it until their agents' Accounts have said they're still
 * wanted, which is asked now.
 */
function sweep(context: Ctx.Context, now: number): void {
  const { sql } = context;
  const reason = stateOf(context);
  const computer = context.entity.kind === "local";
  if (computer && reason === "offline") JobsSql.holdLasting(sql, now);
  else if (computer) StandsActor.ask(context);
  let written: number;
  if (reason === null || reason === "full" || reason === "setup") {
    const stopped = JobsSql.selectHeldStarts(sql);
    const stops = new Set(stopped.map((s) => s.id));
    const waiting =
      reason === "full"
        ? JobsSql.selectWaitingForRoom(sql, JobsSql.MAX_OPEN_JOBS)
        : reason === "setup"
          ? JobsSql.selectQueuedStarts(sql).filter((s) => !stops.has(s.id))
          : [];
    const still = new Set([...stopped, ...waiting].map((s) => s.id));
    written =
      HeldSql.hold(sql, stopped, computer ? "offline" : "stopped", now) +
      (reason === null ? 0 : HeldSql.hold(sql, waiting, reason, now)) +
      HeldSql.release(
        sql,
        HeldSql.selectJobs(sql).filter((job) => !still.has(job)),
      );
  } else
    written = HeldSql.hold(sql, JobsSql.selectQueuedStarts(sql), reason, now);
  if (written === 0) return;
  lookAgain(context);
  // Where the Tenant is being asked, what follows its answer queues the send (`note`).
  context.held.untold = context.held.limit === "asking";
  if (!context.held.untold)
    QueueSql.ensure(
      sql,
      { type: "held/send" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/** A start was held: whether a limit keeps the codespace asleep is asked for it too, where it didn't when last asked. */
function lookAgain(context: Ctx.Context): void {
  if (context.entity.kind !== "codespace") return;
  if (context.held.limit === "none") context.held.limit = "look";
}

/** Kinds of job that start a session, which a held runner holds as an ask of its person. */
const STARTS: readonly RunnerQueue.JobKind[] = [
  "start",
  "wake",
  "resume",
  "fresh",
];

/** In the enqueue's transaction: a start queued while the runner holds its starts is held from now. */
function enqueued(
  context: Ctx.Context,
  job: {
    readonly id: string;
    readonly agentId: number;
    readonly kind: RunnerQueue.JobKind;
    /** A wake's, where a turn was cut off: how. */
    readonly cut?: string | undefined;
  },
  now: number,
): void {
  if (!STARTS.includes(job.kind)) return;
  const reason = stateOf(context);
  if (reason === "full" && !JobsSql.NEEDS_ROOM.includes(job.kind)) return;
  if (reason === "offline" && JobsSql.isLasting(context.sql, job.id))
    JobsSql.holdJob(context.sql, job.id, now);
  if (reason === null || HeldSql.hold(context.sql, [job], reason, now) === 0)
    return;
  context.held.untold = true;
  if (job.cut !== undefined) cutWaits(context);
  // It may have been reached since: an answer that it wasn't is only for the starts there were.
  if (limitedOf(context) === false) setLimited(context, null);
  lookAgain(context);
}

/** A codespace's person's list says whom stopping agents there cut off (held-actor.ts), so it's told of one more. */
function cutWaits(context: Ctx.Context): void {
  if (context.entity.kind === "codespace") queueSweep(context);
}

/** In the caller's transaction: a job taken or ended leaves the queue, and a held one is released. */
function left(context: Ctx.Context, job: string): void {
  if (HeldSql.release(context.sql, [job]) === 0) return;
  context.held.untold = true;
  // Its person's list says whom their Stop holds (held-actor.ts).
  if (context.entity.kind === "codespace") queueSweep(context);
}

export {
  IN_TOUCH_MS,
  answered,
  cutWaits,
  enqueued,
  left,
  lifted,
  limited,
  note,
  queueSweep,
  sweep,
  waitsForRoom,
};
