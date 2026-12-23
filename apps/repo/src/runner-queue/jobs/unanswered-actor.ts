// The jobs aspect's message: `jobs/unanswered`, the bound on a stop or retire nobody answers.
//
// A stop's session is `stopping` until its runner answers, and while it is the agent can't start
// again: this queue's live session refuses the start (409 "busy"). Something on the runner's side
// can keep it from ever answering: a container that can't come up (its saved home over its disk,
// keys-lead's, 2026-12-16), or a githostd that took the stop and died. So each stop or retire queues
// this message for BOUND_MS later, and a job still not done then fails, as the runner's own answer
// would: a stop's session ends "stopped, not confirmed: …", a retire's "retired; its folder was kept:
// …". A stop asked again past the bound settles the same way at once (JobsOps.enqueue), which is how
// a stop queued before this message existed, or auth's own hour (endOverdue), ends it.
//
// Must not be lost: nothing else ends a stop nobody answers. The receiver makes no subrequest.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as JobsSql from "./jobs-sql.ts";

interface UnansweredMessage {
  readonly type: "jobs/unanswered";
  readonly job: string;
}

/** Every end that waited while its codespace was locked has its bound from the unlock, by this one message. */
interface OverdueMessage {
  readonly type: "jobs/overdue";
}

type UnansweredActorMessage = UnansweredMessage | OverdueMessage;

/** In the caller's transaction: its codespace was unlocked. */
function queueOverdue(context: Ctx.Context, now: number): void {
  QueueSql.enqueue<OverdueMessage>(
    context.sql,
    { type: "jobs/overdue" },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + JobsOps.STOP_BOUND_MS,
    },
  );
}

/** In the caller's transaction: a stop or retire was queued. */
function queueBound(context: Ctx.Context, job: string, now: number): void {
  QueueSql.enqueue<UnansweredMessage>(
    context.sql,
    { type: "jobs/unanswered", job },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + JobsOps.STOP_BOUND_MS,
    },
  );
}

function receiveUnansweredMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: UnansweredActorMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  context.storage.transactionSync(() => {
    if (message.type === "jobs/overdue") {
      if (JobsOps.settleWaited(context, now))
        QueueSql.enqueue<OverdueMessage>(
          context.sql,
          { type: "jobs/overdue" },
          { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
        );
      return;
    }
    const job = JobsSql.selectJob(context.sql, message.job);
    if (job !== undefined) JobsOps.settleOverdue(context, job, now);
  });
  return Promise.resolve();
}

const unansweredPolicies: Queue.Policies<UnansweredActorMessage> = {
  "jobs/unanswered": {
    kind: "must-not-be-lost",
    ifStuck: "running",
    why: "A stop nobody answers leaves its session `stopping`, and the agent can't start again: nothing else ends it.",
    cost: 0,
    // Nearly always the job was answered, and it reads 1. One that fails a stop or retire also prunes
    // as any answer does, at most 20 done jobs and 20 ended sessions: 119 read and 28 written for a
    // container's retire (measured 2026-12-20), whose session ends and whose folder is queued to be
    // forgotten, and a fifth more.
    rows: { read: 143, written: 34 },
  },
  "jobs/overdue": {
    kind: "must-not-be-lost",
    ifStuck: "running",
    why: "A stop or retire that waited while its codespace was locked has no other bound left, and its session stays `stopping`.",
    cost: 0,
    // A page of 20 ends, each pruning as any answer does.
    rows: { read: 2200, written: 440 },
  },
};

export type { UnansweredActorMessage as Message };
export {
  unansweredPolicies as policies,
  queueBound,
  queueOverdue,
  receiveUnansweredMessage as receive,
};
