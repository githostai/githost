// The held aspect's ops (program#474): a start held on the runner's person, or its organization, says so wherever they look.
// A person's own codespace holds its starts while githost-runner isn't standing by or nobody is signed in to Claude there (standing-by.ts); a computer, a person's own
// or an organization's (githost#763), while it's offline, or while no agent can start there (githost#639). A Stop of a codespace holds what was under way there, a start at a time (jobs' held_at). Each queued start held so is told to its agent's Account as an ask of its owner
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
import { cannotStart, heldBy } from "../codespace/standing-by.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import * as LinkOps from "../link/link-ops.ts";
import * as HeldSql from "./held-sql.ts";

/** A computer that reported this recently is in touch, as untaken-actor.ts counts it. */
const IN_TOUCH_MS = 5 * 60_000;

/**
 * What holds the runner's starts on its owner now (a few R): the most pressing of a codespace's reasons,
 * or a computer out of touch, or where no agent can start now (githost#639). An organization's computer holds them on the organization, so every list
 * says what they wait for and nobody is told it's theirs to answer (githost#763). Nothing for an agent's
 * container, which githost boots.
 */
function reasonNow(
  context: Ctx.Context,
  now: number,
): HeldSql.RunnerReason | null {
  const { kind, seenAt, revokedAt } = context.entity;
  if (revokedAt !== null) return null;
  if (kind === "codespace") {
    const waits = heldBy(context);
    if (waits.includes("not-standing-by")) return "runner";
    if (waits.includes("sign-in")) return "sign-in";
    return null;
  }
  if (kind !== "local") return null;
  const inTouch =
    LinkOps.online(context, now) ||
    now - context.held.runnerAt < IN_TOUCH_MS ||
    (seenAt !== null && now - seenAt < IN_TOUCH_MS);
  return inTouch ? cannotStart(context) : "offline";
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
 * codespace's reasons read (its own row).
 */
function note(context: Ctx.Context, now: number): void {
  const { sql, held } = context;
  const reason = reasonNow(context, now);
  if (reason !== stateOf(context)) {
    HeldSql.setState(sql, reason);
    held.reason = reason;
    queueSweep(context);
  }
  if (!held.untold) return;
  held.untold = false;
  QueueSql.ensure(
    sql,
    { type: "held/send" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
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
 * does, those its person's Stop holds are held for that, and every other released. Then the send queued for
 * what changed. Bounded by the runner's open jobs (MAX_OPEN_JOBS).
 */
function sweep(context: Ctx.Context, now: number): void {
  const { sql } = context;
  const reason = stateOf(context);
  let written: number;
  if (reason === null) {
    const stopped = JobsSql.selectHeldStarts(sql);
    const still = new Set(stopped.map((s) => s.id));
    written =
      HeldSql.hold(sql, stopped, "stopped", now) +
      HeldSql.release(
        sql,
        HeldSql.selectJobs(sql).filter((job) => !still.has(job)),
      );
  } else
    written = HeldSql.hold(sql, JobsSql.selectQueuedStarts(sql), reason, now);
  if (written > 0)
    QueueSql.ensure(
      sql,
      { type: "held/send" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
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
  },
  now: number,
): void {
  if (!STARTS.includes(job.kind)) return;
  const reason = stateOf(context);
  if (reason !== null && HeldSql.hold(context.sql, [job], reason, now) > 0)
    context.held.untold = true;
}

/** In the caller's transaction: a job taken or ended leaves the queue, and a held one is released. */
function left(context: Ctx.Context, job: string): void {
  if (HeldSql.release(context.sql, [job]) === 0) return;
  context.held.untold = true;
  // Its person's list says whom their Stop holds (held-actor.ts).
  if (context.entity.kind === "codespace") queueSweep(context);
}

export { IN_TOUCH_MS, enqueued, left, note, queueSweep, reasonNow, sweep };
