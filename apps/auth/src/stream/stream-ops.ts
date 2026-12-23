// The stream aspect's ops: record an account fact on the Account stream, and deliver what the home
// Tenant hasn't acked, in order (repo's ingest, POST /replication/deliver, one subrequest).
//
// A fact is recorded in the same synchronous stretch as the row change it reports, so the two
// commit together. Delivery comes after, and may fail; what isn't acked stays, and the stream's one
// queued delivery (stream-actor.ts) carries on until it is.
//
// Interleaving: delivery awaits the Tenant. Another request may record meanwhile, or deliver the
// same events; the cursor only moves forward (ackThrough), and the Tenant answers a batch that
// doesn't follow on with where to resend from, so overlap costs a call and nothing else.
//
// An event the home can't apply holds up what's behind it, and one that says an agent has ended or stopped
// mustn't wait for that. So every delivery has the newest account/standing: in its place, or besides (`ahead`) where a
// backlog keeps it out. The home applies only what it takes away until its turn comes.
import { HttpError, errorText } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import { signService } from "../sign.ts";
import type * as Stream from "./stream.ts";
import * as StreamSql from "./stream-sql.ts";

/** The first retry waits this long, doubling to RETRY_CAP_MS. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 10 * 60_000;
/**
 * A delivery carrying an agent's standing (its version and its stop) is tried at least this often:
 * until the home has it, a seal names a version the home doesn't hold, and the agent may do almost
 * nothing. At the general cap, a home that refused for a few minutes while a deploy changed over
 * left one waiting 25 (githost#77).
 */
const STANDING_RETRY_CAP_MS = 30_000;

/** One try: how it went; on a failure, whether it carried a standing, and how long the home asked to wait. */
interface Tried {
  readonly result: Stream.Delivered;
  readonly carriesStanding: boolean;
  readonly retryAfterMs: number | undefined;
}

/** The account's home Tenant: its owner's for an agent, its own for a person or an organization. */
function homeOf(entity: Account.Val): number {
  return entity.ownerId ?? entity.accountId;
}

/** Record `fact` on the stream: its seq. Call it in the stretch that writes the change it reports. */
function record(
  context: Account.Context,
  fact: Stream.Fact,
  now: number,
): number {
  return StreamSql.appendEvent(context.sql, fact, now);
}

/** One delivery of what's unacked, up to MAX_DELIVER events. */
async function deliver(
  context: Account.Context,
  rid: string,
): Promise<Stream.Delivered> {
  return (await tryDelivery(context, rid)).result;
}

async function tryDelivery(
  context: Account.Context,
  rid: string,
): Promise<Tried> {
  const { sql, entity, env } = context;
  const before = StreamSql.selectCursor(sql);
  const done = (result: Stream.Delivered): Tried => ({
    result,
    carriesStanding: false,
    retryAfterMs: undefined,
  });
  if (before.acked >= before.lastSeq) return done("done");
  const events = StreamSql.selectPending(sql, before.acked);
  const last = events.at(-1)?.seq ?? before.acked;
  const ahead =
    before.standingSeq !== null && before.standingSeq > last
      ? StreamSql.selectEvent(sql, before.standingSeq)
      : undefined;
  const carriesStanding =
    ahead !== undefined || events.some((e) => e.type === "account/standing");
  let answer: TenantClient.Ingest.DeliverAnswer;
  try {
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "replication",
      aud: ["repo"],
      acting: { for: entity.accountId },
      rid,
    });
    answer = await TenantClient.deliver(
      { TenantDomain: env.TenantDomain, token },
      { tenantId: homeOf(entity) },
      {
        stream: {
          kind: "account",
          id: entity.accountId,
          epoch: before.epoch,
        },
        events,
        ...(ahead?.type === "account/standing" ? { ahead } : {}),
      },
    );
  } catch (error) {
    // The home is on a later run of the stream: this object's storage went back to before it began.
    // Or it took a newer version, sent before this run began, after it was asked which one it held.
    if (
      error instanceof HttpError &&
      (error.type === "stream-superseded" || error.type === "grant-held")
    )
      askStartOver(context, before.epoch, 0, Date.now());
    // Its status, type and message in the line itself (errorText): a log that keeps an Error beside
    // a string keeps only its stack, which says where but never what (githost/lead's stalled stream).
    const what =
      " to tenant t" +
      String(homeOf(entity)) +
      " at seq " +
      String(before.acked + 1) +
      ": " +
      errorText(error);
    if (!(error instanceof HttpError) || error.status >= 500)
      console.error("stream: delivery failed" + what);
    else console.error("stream: delivery refused" + what);
    return {
      result: "failed",
      carriesStanding,
      retryAfterMs:
        error instanceof HttpError && error.retryAfter !== undefined
          ? error.retryAfter * 1000
          : undefined,
    };
  }
  // Started over while this was on its way: its answer is about a run that's gone.
  const now = StreamSql.selectCursor(sql);
  if (now.epoch !== before.epoch) return done("more");
  // The home has applied more than was ever sent: this object's storage has gone back.
  if ("acked" in answer && answer.acked > now.lastSeq) {
    console.error(
      "stream: account " +
        String(entity.accountId) +
        " is at seq " +
        String(now.lastSeq) +
        " and its home at " +
        String(answer.acked) +
        ": it starts over",
    );
    askStartOver(context, before.epoch, 0, Date.now());
    return { result: "failed", carriesStanding, retryAfterMs: undefined };
  }
  if ("resendFrom" in answer) {
    const oldest = StreamSql.selectOldestSeq(sql);
    if (answer.resendFrom - 1 > StreamSql.selectCursor(sql).acked) {
      // The Tenant holds more than this cursor knew: catch up to it.
      StreamSql.ackThrough(sql, answer.resendFrom - 1);
    } else if (oldest === undefined || answer.resendFrom < oldest) {
      console.error(
        "stream: the Tenant asks to resend from " +
          answer.resendFrom +
          ", which this account no longer holds",
      );
      return { result: "failed", carriesStanding, retryAfterMs: undefined };
    }
    return done("more");
  }
  if (answer.refused.length > 0)
    console.error("stream: the Tenant refused events", answer.refused);
  const acked = StreamSql.ackThrough(sql, answer.acked);
  // It took nothing: its home is stuck at this one (it can't read it, or can't apply it). Tried again
  // later, as a failure is, and said, since only a deploy or a person moves it.
  if (acked <= before.acked && acked < StreamSql.selectCursor(sql).lastSeq) {
    console.error(
      "stream: account " +
        String(entity.accountId) +
        " is stuck at seq " +
        String(acked + 1) +
        " (" +
        (events[0]?.type ?? "no event") +
        ") at tenant t" +
        String(homeOf(entity)),
    );
    return { result: "failed", carriesStanding, retryAfterMs: undefined };
  }
  return done(acked < StreamSql.selectCursor(sql).lastSeq ? "more" : "done");
}

/** Queue the stream's delivery for `dueAt`. One waiting for no later covers it, and nothing is written. */
function scheduleDelivery(
  context: Account.Context,
  dueAt: number,
  attempt: number,
): void {
  QueueSql.ensure(
    context.sql,
    { type: "stream/deliver", attempt },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: dueAt,
      failing: attempt > 0 ? true : undefined,
    },
  );
}

/**
 * Queue the stream's starting over (start-over-ops.ts), unless its epoch is past `after` by then.
 * `attempt` counts the tries before it.
 */
function askStartOver(
  context: Account.Context,
  after: number,
  attempt: number,
  now: number,
): void {
  QueueSql.ensure(
    context.sql,
    { type: "stream/start-over", after, attempt },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled:
        attempt === 0
          ? now
          : now +
            Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), STANDING_RETRY_CAP_MS),
      failing: attempt > 0 ? true : undefined,
    },
  );
}

/** Queue the delivery of what this transaction has just recorded: unacked for sure, so nothing is read. */
function scheduleRecorded(context: Account.Context, now: number): void {
  scheduleDelivery(context, now, 0);
}

/** Queue a delivery when anything recorded is still unacked; nothing when all of it was delivered. */
function schedulePending(context: Account.Context, now: number): void {
  const { acked, lastSeq } = StreamSql.selectCursor(context.sql);
  if (acked < lastSeq) scheduleDelivery(context, now, 0);
}

/**
 * When the next try after `attempt` failed tries is due: doubling, to STANDING_RETRY_CAP_MS for a
 * standing and RETRY_CAP_MS otherwise, and never sooner than the home asked (Retry-After), up to
 * RETRY_CAP_MS.
 */
function retryAt(now: number, attempt: number, tried: Tried): number {
  const backoff = Math.min(
    RETRY_BASE_MS * 2 ** attempt,
    tried.carriesStanding ? STANDING_RETRY_CAP_MS : RETRY_CAP_MS,
  );
  return (
    now + Math.min(Math.max(backoff, tried.retryAfterMs ?? 0), RETRY_CAP_MS)
  );
}

/**
 * Deliver now, on the request's own call: what a change that must be in force when it answers
 * (an agent's standing) uses. Whatever it leaves is queued. Answers how it went.
 */
async function deliverNow(
  context: Account.Context,
  rid: string,
): Promise<Stream.Delivered> {
  const tried = await tryDelivery(context, rid);
  const now = Date.now();
  if (tried.result === "more") scheduleDelivery(context, now, 0);
  if (tried.result === "failed")
    scheduleDelivery(context, retryAt(now, 0, tried), 1);
  return tried.result;
}

/** The queued delivery: deliver, and queue the next if anything is left. */
async function deliverQueued(
  context: Account.Context,
  attempt: number,
): Promise<void> {
  const tried = await tryDelivery(context, crypto.randomUUID());
  const now = Date.now();
  if (tried.result === "more") scheduleDelivery(context, now, 0);
  if (tried.result === "failed")
    scheduleDelivery(context, retryAt(now, attempt, tried), attempt + 1);
}

export {
  STANDING_RETRY_CAP_MS,
  RETRY_CAP_MS,
  askStartOver,
  deliver,
  deliverNow,
  deliverQueued,
  homeOf,
  record,
  scheduleDelivery,
  schedulePending,
  scheduleRecorded,
};
