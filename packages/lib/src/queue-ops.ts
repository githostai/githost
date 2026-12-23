// A Domain's actor queue: the drain and the alarm schedule (the owner's backend-actor). The
// composing Domain's alarm calls drain with its Context, its receiver (the prefix dispatch over its
// aspects' messages), its policies, and whether the runtime is retrying the alarm; its fetch handler
// and alarm end in scheduleNextAlarm.
//
// Interleaving
// - await receive (drainQueue): the alarm isn't re-entrant, so no other message runs meanwhile;
//   requests do, and may enqueue: a trigger for the message running is held in memory and runs it
//   again after (queue-sql.ts). A request's tail leaves the alarm alone while a drain runs, so a
//   drain that dies is retried by the runtime (which retries only an alarm nobody has moved since).
// - await getAlarm / setAlarm / deleteAlarm (scheduleNextAlarm): storage calls, which keep the input
//   gate shut; nothing runs between them.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isNamed } from "./domain-fetch.ts";
import type * as Queue from "./queue.ts";
import { RETRY } from "./queue.ts";
import * as QueueSql from "./queue-sql.ts";
import { meterPart } from "./row-meter-part.ts";

/** At most this many messages a drain, whatever their cost: a free message still takes time. */
const QUEUE_DRAIN_MAX = 50;

/** How long an alarm already due is trusted to arrive before it's set again. */
const ALARM_GRACE_MS = 10_000;

/** How long a message that can never fit an invocation's budget is held between its loud logs. */
const OVER_BUDGET_HOLD_MS = 5 * 60_000;

/**
 * How long a message of a type this code doesn't know waits between looks (queue.ts, unknown types):
 * kept, never dropped, so the code that knows it runs it; a look costs a claim and a log line.
 */
const UNKNOWN_HOLD_MS = 6 * 60 * 60_000;

/**
 * How long a must-not-be-lost message that has failed every attempt waits before each of its next tries. Its
 * attempts all fall within about a minute, and so can all fall within a deploy, while an object here and the one it
 * calls run different versions (githost/githost#854): these come after one.
 */
const KEPT_TRIES_MS: readonly number[] = [5 * 60_000, 25 * 60_000];

/**
 * How long it waits between its tries once those have failed too: it's stuck. Kept, never dropped (its
 * receiver is meant never to throw, so one that does is a bug a deploy fixes), and off its lane's hold, so
 * the rest of its aspect runs meanwhile.
 */
const STUCK_HOLD_MS = 6 * 60 * 60_000;

/**
 * How long a step may have been failing before whoever runs the instance is told: half an hour, which a
 * deploy or an object that's briefly out of reach is over in.
 */
const STUCK_AFTER_MS = 30 * 60_000;

/** While the same steps are stuck, the directory is told again this often. */
const STUCK_TELL_MS = 30 * 60_000;

/**
 * What's told counts until this long after the object would next tell it: an object that's gone, or a
 * telling that was lost, leaves nothing said for good.
 */
const STUCK_COUNTS_MS = 60 * 60_000;

/** One kind of step that's stuck in an object, as the directory keeps it. */
interface QueueStuck {
  readonly type: string;
  readonly means: Queue.IfStuck;
  /** When it first failed. */
  readonly since: number;
  /** Until when this counts, unless the object says so again. */
  readonly until: number;
}

/** Put a message of a type this code doesn't know off, off its lane's hold, and say so loudly. */
function keepUnknown(
  context: Queue.Context,
  message: Queue.Claimed<Queue.Message>,
  entity: string,
  until: number,
): void {
  QueueSql.postpone(context.sql, message, until);
  console.error(
    `NEVER RUNS ${entity} ${message.type} #${String(message.messageId)}: no receiver here knows its type. Kept, and looked at again in ${String(UNKNOWN_HOLD_MS / 3_600_000)} hours, until code that knows it is deployed.`,
  );
}

/** What a drain runs messages with. */
interface QueueDrainParams<C extends Queue.Context, M extends Queue.Message> {
  /** Names the object in logs: `repo:acme/web`. */
  readonly entity: string;
  /** The composing Domain's receiver: dispatch by prefix to the owning aspect. */
  readonly receive: (
    access: Queue.ReceiveAccess<C>,
    message: M,
  ) => Promise<void>;
  readonly policies: Queue.Policies<M>;
  /** Undefined: Date.now. */
  readonly now?: (() => number) | undefined;
  /**
   * The subrequests this invocation has left (the Worker's budget counter): the drain runs a
   * message only when its type's cost fits. A parameter, so the library depends on no Worker's
   * counter (architect, 2026-12-14).
   */
  readonly budgetLeft: () => number;
  /**
   * The whole invocation's budget, when it has one (drainBudget). A message whose type costs more can
   * never run in any invocation: it's held OVER_BUDGET_HOLD_MS at a time and logged as an error, never
   * dropped, so the deploy that fixes its cost runs it.
   */
  readonly budget?: number | undefined;
  /**
   * What a message may make past its type's cost: a unit of work's own lookups, such as the
   * directory's one primary retry (directory d1.ts FOUND_RETRIES). Charged to each message whose type
   * makes any call (a cost of 0 makes none, so it can't make that one), so a drain of many stays
   * within its budget. Undefined: 0.
   */
  readonly perMessage?: number | undefined;
  /** The wait before a failed message's next attempt, from its attempts and its type's retry policy. */
  readonly retryAfter: (attempts: number, retry: Queue.Retry) => number;
  /**
   * The runtime is retrying this alarm (its AlarmInvocationInfo.isRetry): the last invocation may have
   * died mid-message. Each message's attempt is then written before it runs, so one that kills its
   * invocation every time is counted, and dropped at its last attempt like one that throws. An alarm
   * that isn't retried writes nothing to claim.
   */
  readonly retrying?: boolean | undefined;
  /**
   * Tells the directory everything this object has stuck, in place of what it said before: none, once
   * nothing is. One call, and none while nothing is stuck. Undefined: only the log says it.
   */
  readonly tellStuck?:
    | ((stuck: readonly QueueStuck[]) => Promise<void>)
    | undefined;
}

/**
 * How a drain ended. A lane held by its backoff, or work scheduled later, is neither: the alarm says
 * when the drain next has something to do (scheduleNextAlarm).
 */
interface QueueDrained {
  /** Messages done. */
  readonly done: number;
  /** Messages dropped at their last attempt, logged. */
  readonly dropped: number;
  /** Whether it stopped with a message due now that it didn't run (its budget or its cap). */
  readonly more: boolean;
}

/** What failed, for the log line: the object, the message, its attempts, and the error. */
interface QueueFailure {
  readonly entity: string;
  /** Its type's kind; undefined for a type the running code doesn't know. */
  readonly kind: Queue.Kind | undefined;
  readonly type: string;
  readonly messageId: number;
  readonly attempts: number;
  readonly error: unknown;
}

function describeQueueFailure(f: QueueFailure): string {
  return (
    (f.kind ?? "unknown-type") +
    " queue " +
    f.entity +
    ": " +
    f.type +
    " #" +
    String(f.messageId) +
    " (attempt " +
    String(f.attempts) +
    "): " +
    (f.error instanceof Error ? f.error.message : String(f.error))
  );
}

/** How a failed message is held: its type's retry policy, the backoff, and the time. */
interface QueueHold {
  readonly retry: Queue.Retry;
  readonly retryAfter: (attempts: number, retry: Queue.Retry) => number;
  readonly now: number;
}

/**
 * A message that has failed its `failure.attempts`th attempt: held, with its lane, with backoff, until
 * its type's last. Then a may-be-dropped message is dropped and logged loudly; a must-not-be-lost one
 * is kept, never dropped: off its lane's hold, tried again after each of KEPT_TRIES_MS, and then every
 * STUCK_HOLD_MS, until a deploy that fixes its receiver runs it, and said to be stuck meanwhile (sayStuck). Whether it was dropped (a message
 * asked for again since it first failed runs once more for those asks instead: queue-sql.ts drop).
 */
function failQueueMessage(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
  failure: QueueFailure,
  hold: QueueHold,
): boolean {
  const { retry, now } = hold;
  if (
    failure.attempts >= retry.attempts &&
    failure.kind === "must-not-be-lost"
  ) {
    const wait =
      KEPT_TRIES_MS[failure.attempts - retry.attempts] ?? STUCK_HOLD_MS;
    QueueSql.postpone(sql, claimed, now + wait, {
      attempts: failure.attempts,
      at: now,
    });
    console.error(
      `kept ${describeQueueFailure(failure)} (must not be lost: tried again in ${String(wait / 60_000)} minutes)`,
      failure.error,
    );
    return false;
  }
  if (failure.attempts >= retry.attempts) {
    const gone = QueueSql.drop(sql, claimed, now);
    console.error(
      "DROPPED " +
        describeQueueFailure(failure) +
        (gone ? "" : " (asked for again since: it runs once more for that)"),
      failure.error,
    );
    return true;
  }
  QueueSql.hold(sql, claimed, {
    until: now + hold.retryAfter(failure.attempts, retry),
    attempts: failure.attempts,
    failed: failure.kind === "must-not-be-lost" ? now : undefined,
  });
  console.warn("held " + describeQueueFailure(failure));
  return false;
}

/**
 * A drain, and then what it leaves stuck told to the directory (tellStuck), so whoever runs the
 * instance hears of it from githost.
 */
async function drainQueue<C extends Queue.Context, M extends Queue.Message>(
  context: C,
  params: QueueDrainParams<C, M>,
): Promise<QueueDrained> {
  const ran: QueueRan = { stuck: false };
  const drained = await runQueue(context, params, ran);
  if (ran.stuck) await sayStuck(context, params);
  return drained;
}

/** What a drain ran, for what it says after. */
interface QueueRan {
  /** Whether a message it ran had been stuck: the directory may still say so. */
  stuck: boolean;
}

/**
 * After a drain that ran a message that had been stuck, tell the directory what this object has stuck
 * now: when that changed, before what was told stops counting, and at least every STUCK_TELL_MS that one
 * is tried. None of it left is told too. So while nothing is stuck this reads and calls nothing. Never
 * throws: a telling that failed is made by the next try, or stops counting.
 */
async function sayStuck<C extends Queue.Context, M extends Queue.Message>(
  context: C,
  params: QueueDrainParams<C, M>,
): Promise<void> {
  const memory = QueueSql.memory(context.sql);
  const now = (params.now ?? Date.now)();
  const stuck: QueueStuck[] = [];
  let last = 0;
  for (const { type, since, next } of QueueSql.failing(
    context.sql,
    now - STUCK_AFTER_MS,
  )) {
    const means = Object.hasOwn(params.policies, type)
      ? params.policies[type as M["type"]].ifStuck
      : undefined;
    if (means === undefined) continue;
    last = Math.max(last, next);
    const until = Math.max(next, now + STUCK_TELL_MS) + STUCK_COUNTS_MS;
    stuck.push({ type, means, since, until });
  }
  const what = stuck
    .map((s) => s.type)
    .sort()
    .join(" ");
  const { told } = memory;
  if (
    told?.what === what &&
    (what === "" || (now - told.at < STUCK_TELL_MS && last <= told.until))
  )
    return;
  for (const s of stuck)
    console.error(
      `STUCK ${params.entity}: ${s.type} has failed for ${String(Math.round((now - s.since) / 60_000))} minutes (must not be lost: kept, and tried again)`,
    );
  try {
    await params.tellStuck?.(stuck);
    memory.told = {
      what,
      at: now,
      until: Math.min(...stuck.map((s) => s.until)),
    };
  } catch (error) {
    console.error(`${params.entity}: what's stuck wasn't told`, error);
  }
}

/**
 * Run the queue's messages in order, one at a time, while the invocation's subrequest budget covers
 * the next one's declared cost (githost's departure from the skill's unbounded loop: the charter fixes
 * each invocation's subrequests). A receiver that throws holds its message's lane, its aspect, with
 * backoff until its type's last attempt, when it's dropped and logged loudly; the drain goes on with
 * the other lanes. A subrequest budget overrun is a design error, not the message's failure: the
 * message goes back unrun and the overrun propagates.
 */
async function runQueue<C extends Queue.Context, M extends Queue.Message>(
  context: C,
  params: QueueDrainParams<C, M>,
  ran: QueueRan,
): Promise<QueueDrained> {
  const now = params.now ?? Date.now;
  const memory = QueueSql.memory(context.sql);
  const policyOf = (type: string): Queue.TypePolicy | undefined =>
    Object.hasOwn(params.policies, type)
      ? params.policies[type as M["type"]]
      : undefined;
  // The alarm that runs this is spent: what's stored after it is what this drain's tail sets.
  memory.armed = null;
  memory.draining = true;
  let done = 0;
  let dropped = 0;
  try {
    for (let i = 0; i < QUEUE_DRAIN_MAX; i++) {
      const { claimed: message } = QueueSql.claim<M>(
        context.sql,
        now(),
        params.retrying === true,
      );
      if (message === undefined) {
        QueueSql.leaveGroups(context.sql);
        return { done, dropped, more: false };
      }
      if (message.failing !== null && message.failing <= now() - STUCK_AFTER_MS)
        ran.stuck = true;
      // A stored type this code doesn't know (rolled back, or written by a newer version) has no
      // policy: it's kept for code that does, never dropped, and holds nothing else up.
      const policy = policyOf(message.type);
      if (policy === undefined) {
        keepUnknown(context, message, params.entity, now() + UNKNOWN_HOLD_MS);
        continue;
      }
      const retry = policy.retry ?? RETRY;
      const cost = charged(policy.cost, params.perMessage ?? 0);
      if (params.budget !== undefined && cost > params.budget) {
        QueueSql.hold(context.sql, message, {
          until: now() + OVER_BUDGET_HOLD_MS,
          attempts: message.attempts,
          failed: policy.kind === "must-not-be-lost" ? now() : undefined,
        });
        console.error(
          `NEVER RUNS ${params.entity} ${message.type} #${String(message.messageId)}: its type costs ${String(cost)} subrequests, more than an invocation's whole budget of ${String(params.budget)}. Held until code whose cost fits is deployed.`,
        );
        continue;
      }
      if (cost > params.budgetLeft()) {
        QueueSql.unclaim(context.sql);
        QueueSql.leaveGroups(context.sql);
        memory.next = now();
        return { done, dropped, more: true };
      }
      const attempts = message.attempts + 1;
      if (params.retrying === true) {
        if (message.attempts >= retry.attempts) {
          // Its attempts were all written as they began, and none ended: each invocation died on it.
          const failure: QueueFailure = {
            entity: params.entity,
            kind: policy.kind,
            type: message.type,
            messageId: message.messageId,
            // One that was kept has no hold: the try an invocation just died on is written nowhere yet.
            attempts:
              message.heldUntil === null
                ? message.attempts + 1
                : message.attempts,
            error: new Error("its invocation ended mid-message"),
          };
          if (
            failQueueMessage(context.sql, message, failure, {
              retry,
              retryAfter: params.retryAfter,
              now: now(),
            })
          )
            dropped++;
          continue;
        }
        QueueSql.markAttempt(context.sql, message, {
          until: now() + params.retryAfter(attempts, retry),
          attempts,
        });
      }
      context.activeStream = new AbortController();
      try {
        await meterPart(
          "message " + message.type,
          async () => {
            await params.receive({ context }, message.payload);
            QueueSql.ack(context.sql, message);
          },
          policy.rows,
          { type: message.type, key: message.key, cost },
        );
        done++;
      } catch (error) {
        if (isNamed(error, "SubrequestBudgetExceeded")) {
          QueueSql.unclaim(context.sql);
          QueueSql.leaveGroups(context.sql);
          throw error;
        }
        // A type its policies list and its receiver doesn't: kept like one with no policy.
        if (isNamed(error, "UnknownQueueMessage")) {
          keepUnknown(context, message, params.entity, now() + UNKNOWN_HOLD_MS);
          continue;
        }
        const failure: QueueFailure = {
          entity: params.entity,
          kind: policy.kind,
          type: message.type,
          messageId: message.messageId,
          attempts,
          error,
        };
        if (
          failQueueMessage(context.sql, message, failure, {
            retry,
            retryAfter: params.retryAfter,
            now: now(),
          })
        )
          dropped++;
      } finally {
        context.activeStream = undefined;
      }
    }
    // The cap: more only if a message is due now (one in a held lane makes the next drain move it).
    QueueSql.leaveGroups(context.sql);
    const next = QueueSql.nextDue(context.sql);
    memory.next = next;
    return { done, dropped, more: next !== null && next <= now() };
  } catch (error) {
    memory.next = undefined;
    throw error;
  } finally {
    memory.draining = false;
    // Begun and not left, as when this throws: their rows are whole, and run again from the start.
    memory.groups = [];
  }
}

/**
 * The tail of every fetch and alarm, in a `finally`: set the alarm from the queue. Due work fires it
 * now, work in a held lane at its hold's end, scheduled work at its time, and an empty queue deletes
 * it so the object can hibernate. `also` is another time the object needs its alarm for (today's
 * `_retention` passes, while a class moves onto the queue; undefined when it has none). Called only
 * on a constructed Domain: the skill's fetch tail runs it only when the context exists.
 *
 * What it reads (the wiki's What-githost-may-cost, rule 2): nothing, when this wake already knows when the queue is next due
 * (each enqueue and each claim keeps that in memory) and what alarm is stored; otherwise one row per
 * priority, the first of each, and the alarm, once. It calls setAlarm only when the time moves.
 *
 * Two things the runtime does with an alarm that this allows for (workerd's armAlarmHandler; its
 * delivery shows as "canceled" in the logs, and the handler never runs):
 * - It retries an alarm whose invocation died only while the stored alarm is still that one. So a
 *   request's tail leaves the alarm alone while a drain runs: the drain's own tail arms it after.
 * - It cancels a delivery when the alarm has moved since. So one that's due already is left as it
 *   is: moved to now by every request, it would be put off by each.
 */
async function scheduleNextAlarm(
  context: Queue.Context,
  now: number,
  also?: number,
): Promise<void> {
  const memory = QueueSql.memory(context.sql);
  if (memory.draining) return;
  if (memory.next === undefined) {
    // The wake's one look at the queue: its next due, and its held lanes for the drain's claims.
    memory.next = QueueSql.nextDue(context.sql);
    memory.held ??= QueueSql.heldLanes(context.sql);
  }
  const queued = memory.next;
  const at =
    queued === null
      ? also
      : also === undefined
        ? queued
        : Math.min(queued, also);
  // Null is known (none, or the one this alarm's drain spent); undefined is unread this wake.
  if (memory.armed === undefined)
    memory.armed = await context.storage.getAlarm();
  const set = memory.armed;
  if (at === undefined) {
    if (set !== null) {
      await context.storage.deleteAlarm();
      memory.armed = null;
    }
    return;
  }
  const when = Math.max(at, now);
  const arriving = set !== null && set <= now && now - set < ALARM_GRACE_MS;
  if (when === now && arriving) return;
  if (set !== when) {
    await context.storage.setAlarm(when);
    memory.armed = when;
  }
}

/**
 * Set the alarm for `at` alone, whatever the queue has due: for a Domain that holds its queue for a
 * while. As scheduleNextAlarm, one that's due already is left as it is, and a run under way sets its
 * own at its end.
 */
async function armFor(context: Queue.Context, at: number): Promise<void> {
  const memory = QueueSql.memory(context.sql);
  if (memory.draining) return;
  if (memory.armed === undefined)
    memory.armed = await context.storage.getAlarm();
  const now = Date.now();
  const set = memory.armed;
  if (at <= now && set !== null && set <= now && now - set < ALARM_GRACE_MS)
    return;
  if (set !== at) {
    await context.storage.setAlarm(at);
    memory.armed = at;
  }
}

/**
 * An alarm that runs `message` alone, ahead of the queue, for a Domain that holds its queue
 * (armFor); none: only the alarm is spent. Nothing is claimed or written: the message's own row, if
 * it has one, runs in its turn and must find the work done. A throw is the caller's alarm's.
 */
async function runNow<C extends Queue.Context, M extends Queue.Message>(
  context: C,
  message: M | undefined,
  policies: Queue.Policies<M>,
  receive: (access: Queue.ReceiveAccess<C>, message: M) => Promise<void>,
  /** What a message may make past its type's cost, as the drain's. */
  perMessage: number,
): Promise<void> {
  const memory = QueueSql.memory(context.sql);
  memory.armed = null;
  if (message === undefined) return;
  memory.draining = true;
  context.activeStream = new AbortController();
  const policy = policies[message.type as M["type"]];
  try {
    await meterPart(
      "message " + message.type,
      () => receive({ context }, message),
      policy.rows,
      {
        type: message.type,
        key: JSON.stringify(message),
        cost: charged(policy.cost, perMessage),
      },
    );
  } finally {
    context.activeStream = undefined;
    memory.draining = false;
  }
}

/**
 * One alarm's drain held to a fixed number of subrequests, `budget`: each message is charged its
 * type's declared cost and `perMessage` as it runs, and the drain stops before a message whose cost no longer fits
 * (the rest wait for the next alarm). The budget is the alarm's declared bound in its Worker's route
 * table, so `limits.subrequests` covers it whatever the queue holds. It must cover every type's
 * cost, or a message of that type would never run: the Worker's tests hold it to that.
 */
function drainBudget<C extends Queue.Context, M extends Queue.Message>(
  budget: number,
  policies: Queue.Policies<M>,
  receive: (access: Queue.ReceiveAccess<C>, message: M) => Promise<void>,
  perMessage = 0,
): Pick<
  QueueDrainParams<C, M>,
  "receive" | "budgetLeft" | "budget" | "perMessage"
> {
  const costs = new Map<string, number>(
    Object.entries<Queue.TypePolicy>(policies).map(([type, p]) => [
      type,
      p.cost,
    ]),
  );
  let spent = 0;
  return {
    budget,
    perMessage,
    budgetLeft: () => budget - spent,
    receive: async (access, message) => {
      // The drain runs only types with a policy, so every message here has its cost.
      spent += charged(costs.get(message.type) ?? 0, perMessage);
      await receive(access, message);
    },
  };
}

/** The most any one message of `policies` may cost: its type's declared cost, and `perMessage`. */
function maxCost<M extends Queue.Message>(
  policies: Queue.Policies<M>,
  perMessage = 0,
): number {
  return Math.max(
    0,
    ...Object.values<Queue.TypePolicy>(policies).map((p) =>
      charged(p.cost, perMessage),
    ),
  );
}

/**
 * What a message of a type costing `cost` is charged: its cost, and `perMessage` when it makes any
 * call at all (a type of cost 0 makes none, so none of a unit's own lookups either).
 */
function charged(cost: number, perMessage: number): number {
  return cost === 0 ? 0 : cost + perMessage;
}

export type {
  QueueDrainParams as DrainParams,
  QueueDrained as Drained,
  QueueFailure as Failure,
  QueueStuck as Stuck,
};
/**
 * Forget what this object's queue holds in memory: after its storage is deleted whole, alarm and
 * all, before it may be constructed again in the same wake.
 */
function forgetQueue(context: Pick<Queue.Context, "sql">): void {
  QueueSql.forget(context.sql);
}

export {
  OVER_BUDGET_HOLD_MS,
  UNKNOWN_HOLD_MS,
  KEPT_TRIES_MS,
  STUCK_HOLD_MS,
  STUCK_AFTER_MS,
  STUCK_TELL_MS,
  STUCK_COUNTS_MS,
  forgetQueue as forget,
  armFor,
  drainQueue as drain,
  runNow,
  drainBudget,
  charged,
  maxCost,
  scheduleNextAlarm,
  QUEUE_DRAIN_MAX as DRAIN_MAX,
  ALARM_GRACE_MS,
};
