// The jobs aspect's message: `jobs/untaken`, the deadline on a start no runner takes.
//
// A person's computer that's off, asleep or gone never takes the start githost queued for it, so the
// session sat `starting` with nobody told. Each start, resume or renewal on a computer queues this
// message for DEADLINE_MS later. Then, if no runner has taken the job: while the computer is in touch
// (it reported within IN_TOUCH_MS) the start is only waiting for a place among its running sessions,
// and is looked at again a deadline later; otherwise it fails, as the runner's own answer would, and
// the agent's Account tells whoever made the agent that it couldn't start, and why.
//
// A start a person asked for has none (githost#1156): it waits until the computer is back, held meanwhile
// (held-ops.ts) and asked about before it's handed over (stands-actor.ts). So this is for one another agent
// sent, which waits to hear, and one githost made by itself.
//
// A container's starts have their own deadline (boot-actor.ts), since githost boots it.
//
// Must not be lost: nothing else ends a start nobody takes. The receiver makes no subrequest.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerQueue from "../runner-queue.ts";
import * as LinkOps from "../link/link-ops.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as JobsSql from "./jobs-sql.ts";

interface UntakenMessage {
  readonly type: "jobs/untaken";
  readonly job: string;
  /** It was already put off once, for an object that had just started to hear the computer. */
  readonly listened?: true;
}

/** How long a start may wait untaken before it's looked at: a person is watching "starting". */
const DEADLINE_MS = 15 * 60_000;
/** A computer that reported this recently is in touch (one without a socket: an open socket says so itself). */
const IN_TOUCH_MS = 5 * 60_000;

/** In the caller's transaction: a start, resume or renewal was queued on a person's computer. */
function queueDeadline(context: Ctx.Context, job: string, now: number): void {
  if (RunnerQueue.isCloud(context.entity.kind)) return;
  if (JobsSql.isLasting(context.sql, job)) return;
  QueueSql.enqueue<UntakenMessage>(
    context.sql,
    { type: "jobs/untaken", job },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now + DEADLINE_MS },
  );
}

/**
 * Words for whether the computer was ever in touch, as the agent's maker reads them. No time: the
 * text is read later and anywhere, and a time belongs in its reader's zone, which the page has.
 */
function lastInTouch(seenAt: number | null): string {
  return seenAt === null
    ? "has never been in touch with githost"
    : "was offline";
}

function receiveUntakenMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: UntakenMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  // In touch: its socket open and heard (link-ops.ts), or a report lately (a githostd without one).
  // Asked before the transaction: a silent socket found here is closed, and its leaving written.
  const online = LinkOps.online(context, now);
  context.storage.transactionSync(() => {
    const job = JobsSql.selectJob(context.sql, message.job);
    if (job === undefined || job.state !== "queued") return;
    const { name, seenAt, leftAt } = context.entity;
    // Its socket closing is later word of it than its last report, which is stored an hour apart.
    const heardAt =
      leftAt === null ? seenAt : Math.max(seenAt ?? leftAt, leftAt);
    // Its report is held in memory (sessions-ops.ts noteHeard), so an object that has just started
    // may hold an old time for a computer that's there. It's put off once, long enough for a report,
    // which a started object stores. Once: an object with nothing else to do is gone between alarms,
    // so each of them finds one that has just started.
    const inTouch = online || (seenAt !== null && now - seenAt < IN_TOUCH_MS);
    const listen =
      context.heard === undefined &&
      now - context.startedAt < IN_TOUCH_MS &&
      message.listened === undefined;
    if (inTouch || listen) {
      QueueSql.enqueue<UntakenMessage>(
        context.sql,
        inTouch
          ? { type: "jobs/untaken", job: message.job }
          : { ...message, listened: true },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: now + (inTouch ? DEADLINE_MS : IN_TOUCH_MS),
        },
      );
      return;
    }
    JobsOps.failUntaken(
      context,
      job,
      "never started: no runner took it, and " +
        name +
        " " +
        lastInTouch(heardAt),
      now,
    );
  });
  return Promise.resolve();
}

const untakenPolicies: Queue.Policies<UntakenMessage> = {
  "jobs/untaken": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A start on a computer that never takes it stays `starting` with nobody told: nothing else ends it.",
    cost: 0,
    // Nearly always the job was taken, and it reads 2. One that fails a start also prunes as any
    // answer does, at most 20 done jobs and 20 ended sessions: 228 read and 52 written for a renewal,
    // which settles two sessions, and a fifth more.
    rows: { read: 275, written: 63 },
  },
};

export type { UntakenMessage as Message };
export {
  DEADLINE_MS,
  IN_TOUCH_MS,
  untakenPolicies as policies,
  queueDeadline,
  receiveUntakenMessage as receive,
};
