// The said aspect's message: `said/tell`, what a computer says of itself, told to its owner's Account.
//
// A computer's page asks this object, but the list of an owner's computers and the choice of one for a
// start are the Account's, which can't ask every computer's queue. So what a report says that whoever
// picks a computer needs is told when it changes, on githost-session-moved as `runner/said`: whether
// Claude Code is signed in there, what stands on it, what stops agents from starting there, how many it runs at once and
// which githost-runner it has. A report that says the
// same tells nothing. So is how many of its places are taken, which this object counts itself: `note` runs
// after every request and every alarm (runner-queue-domain.ts), so no start, sleep, Stop or lost computer
// is missed.
//
// The message says how things stand when it's sent. A computer that's off goes on as it last said.
//
// - await ports.sendSaid: one queue send.
//
// Must not be lost: an owner's list would go on saying what's no longer so. A send that fails is tried
// again with backoff.
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as RunnerSql from "../runner-queue-sql.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";

interface SaidMessage {
  readonly type: "said/tell";
}

const MESSAGE: SaidMessage = { type: "said/tell" };
const RETRY_MS = 30_000;

/** The githost-runner it has: the one installed, which the running one goes on as by itself. */
const versionOf = (runner: RunnerQueue.Val): string | undefined =>
  runner.runnerInstalledVersion ?? runner.runnerVersion ?? undefined;

const saidOf = (runner: RunnerQueue.Val, taken: number): string =>
  JSON.stringify([
    runner.claudeSignedIn,
    runner.conditions,
    runner.capacity,
    runner.cannotStart,
    taken,
    versionOf(runner) ?? null,
  ]);

/** Something it says of itself may have changed: its owner's Account hears how it stands, if last told otherwise. */
function queueSaid(context: Ctx.Context, now: number): void {
  const { entity } = context;
  if (
    entity.kind === "container" ||
    entity.saidTold ===
      saidOf(entity, JobsSql.taken(context.sql, entity.capacity))
  )
    return;
  QueueSql.ensure<SaidMessage>(context.sql, MESSAGE, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/**
 * Whether how many of its places are taken changed, after whatever this request or alarm did. Nothing is read
 * where nothing was written since the last look, and a count its owner couldn't be told keeps its retry's time.
 * One that has never reported says it all with its first report.
 */
function note(context: Ctx.Context, now: number): void {
  const { entity, sql, places } = context;
  if (entity.kind === "container" || entity.saidTold === null) return;
  const changes = SessionsSql.changes(sql);
  if ((places?.changes ?? 0) === changes) return;
  const taken = JobsSql.taken(sql, entity.capacity);
  if (places?.taken !== taken) queueSaid(context, now);
  context.places = { taken, changes: SessionsSql.changes(sql) };
}

async function receiveSaidMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: SaidMessage,
): Promise<void> {
  const { context } = access;
  const { entity } = context;
  const now = Date.now();
  const taken = JobsSql.taken(context.sql, entity.capacity);
  const said = saidOf(entity, taken);
  if (entity.saidTold === said) return;
  try {
    await context.ports.sendSaid({
      kind: "runner/said",
      ownerId: entity.ownerId,
      runner: entity.runnerId,
      claudeSignedIn: entity.claudeSignedIn,
      conditions: entity.conditions,
      cannotStart: entity.cannotStart,
      capacity: entity.capacity,
      taken,
      version: versionOf(entity),
      at: now,
    });
  } catch (error) {
    console.error(
      failureLine(
        "runner " + entity.runnerId + ": telling its owner what it says",
        error,
      ),
    );
    QueueSql.ensure<SaidMessage>(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + RETRY_MS,
      failing: true,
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
    ifStuck: "tidying",
    why: "Where a computer is picked would go on saying nobody is signed in there, or not say it.",
    cost: 1,
    rows: { read: 30, written: 9 },
  },
};

export type { SaidMessage as Message };
export {
  note,
  saidPolicies as policies,
  queueSaid,
  receiveSaidMessage as receive,
};
