// The said aspect's message: `said/tell`, what a computer says of itself, told to its owner's Account.
//
// A computer's page asks this object, but the list of an owner's computers and the choice of one for a
// start are the Account's, which can't ask every computer's queue. So what a report says that whoever
// picks a computer needs is told when it changes, on githost-session-moved as `runner/said`: whether
// Claude Code is signed in there, what stands on it, how many it runs at once, and how many are running
// there now, which this object counts itself. A report that says the same tells nothing.
//
// The message says how things stand when it's sent. A computer that's off goes on as it last said.
//
// - await ports.sendSaid: one queue send.
//
// Must not be lost: an owner's list would go on saying what's no longer so. A send that fails is tried
// again with backoff.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as RunnerSql from "../runner-queue-sql.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";

interface SaidMessage {
  readonly type: "said/tell";
}

const MESSAGE: SaidMessage = { type: "said/tell" };
const RETRY_MS = 30_000;

const saidOf = (runner: RunnerQueue.Val, running: number): string =>
  JSON.stringify([
    runner.claudeSignedIn,
    runner.conditions,
    runner.capacity,
    running,
  ]);

/**
 * A report was kept, or a session began or stopped running: its owner's Account hears how it stands, if it was
 * last told otherwise.
 */
function queueSaid(context: Ctx.Context, now: number): void {
  const { entity } = context;
  if (
    entity.kind === "container" ||
    entity.saidTold === saidOf(entity, SessionsSql.countRunning(context.sql))
  )
    return;
  QueueSql.ensure<SaidMessage>(context.sql, MESSAGE, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

async function receiveSaidMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: SaidMessage,
): Promise<void> {
  const { context } = access;
  const { entity } = context;
  const now = Date.now();
  const running = SessionsSql.countRunning(context.sql);
  const said = saidOf(entity, running);
  if (entity.saidTold === said) return;
  try {
    await context.ports.sendSaid({
      kind: "runner/said",
      ownerId: entity.ownerId,
      runner: entity.runnerId,
      claudeSignedIn: entity.claudeSignedIn,
      conditions: entity.conditions,
      capacity: entity.capacity,
      running,
      at: now,
    });
  } catch (error) {
    console.error(
      "runner " + entity.runnerId + ": telling its owner what it says",
      error,
    );
    QueueSql.ensure<SaidMessage>(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + RETRY_MS,
    });
    return;
  }
  context.storage.transactionSync(() => {
    context.entity = RunnerSql.setSaidTold(context.sql, said) ?? context.entity;
    // It may have said something else while that was sent.
    queueSaid(context, Date.now());
  });
}

const saidPolicies: Queue.Policies<SaidMessage> = {
  "said/tell": {
    kind: "must-not-be-lost",
    why: "Where a computer is picked would go on saying nobody is signed in there, or not say it.",
    cost: 1,
    rows: { read: 30, written: 9 },
  },
};

export type { SaidMessage as Message };
export { saidPolicies as policies, queueSaid, receiveSaidMessage as receive };
