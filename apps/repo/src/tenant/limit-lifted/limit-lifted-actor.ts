// The limit-lifted aspect's queued work (githost#1049): agents asleep on a Claude limit until its reset go on sooner
// where the limit lifted early, as after their person changed plan. What says so is another agent's answer from Claude
// on the same sign-in (account/answered). Where that one had been waiting for the same reset, it's proof, and all the
// others are told. Else it may be on another model's limit, so one of those waiting tries first, at most once an hour.
// Each agent's Account decides whether it tries (auth's POST /session/limit-passed, through githost-session-moved).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ingest from "../ingest/ingest.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as LimitLiftedSql from "./limit-lifted-sql.ts";

/** One of those waiting is asked to find out. */
interface LimitTryMessage extends LimitLiftedSql.Ref {
  readonly type: "limit/try";
}

/** Whether the one asked moved at all: one that couldn't is passed over. */
interface LimitLookMessage extends LimitLiftedSql.Ref {
  readonly type: "limit/look";
  readonly agent: number;
  /** When it was asked, ms. */
  readonly at: number;
  /** How many were asked for this answer, it included. */
  readonly asked: number;
}

/** The limit has lifted: those who still wait for its reset are told, a page at a time. */
interface LimitTellMessage extends LimitLiftedSql.Ref {
  readonly type: "limit/tell";
  /** When Claude answered, ms: one that began to wait since was refused after it. */
  readonly at: number;
  /** The agent it answered. */
  readonly by: number;
  /** The last agent told; 0 before the first. */
  readonly after: number;
}

type LimitLiftedMessage = LimitTryMessage | LimitLookMessage | LimitTellMessage;

/** Agents told in one run, in one call. */
const PAGE = 50;

/** The resets one sign-in's agents may wait for that one answer is about: a limit on each of a few models. */
const MAX_RESETS = 4;

/** One agent tries for each reset in this long, and all of them are told at most once in it. */
const EVERY_MS = 60 * 60_000;

/** A reset nearer than this wakes them soon enough. As auth has it (session-ops.ts SOON_OVER_MS). */
const SOON_OVER_MS = 5 * 60_000;

/**
 * How long after an answer the others are told. Claude Code may have a small model answer something before the agent's
 * own model is refused, and by then such an agent is asleep on its limit again.
 */
const HOLDS_MS = 2 * 60_000;

/** How long an agent asked to try has to come up before it's passed over. */
const COMES_UP_MS = 10 * 60_000;

/** Agents asked in turn for one answer, where the ones before never came up. */
const MAX_ASKED = 3;

const limitLiftedPolicies: Queue.Policies<LimitLiftedMessage> = {
  "limit/try": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Agents waiting on a limit that has lifted sleep until its old reset, which can be days away, unless one of them tries. A send that fails throws, and the drain tries it again.",
    cost: 1,
    // Those looked at for one that can try, an index entry and a row each, when most are offline or out of budget.
    rows: { read: 2 * ListingSql.MAX_TRIERS + 12, written: 8 },
  },
  "limit/look": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "One that couldn't try would otherwise count as the hour's try, and the others would wait for nothing.",
    // Another asked in its place.
    cost: 1,
    rows: { read: 2 * ListingSql.MAX_TRIERS + 12, written: 8 },
  },
  "limit/tell": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "The limit has lifted and nothing else tells those who wait for its reset. Queued because any number may wait. A send that fails throws, and the drain tries it again.",
    cost: 1,
    rows: { read: 2 * PAGE + 10, written: 6 },
  },
};

const FOREGROUND = { priority: Queue.PRIORITY_FOREGROUND } as const;

/**
 * Claude answered an agent's first turn since it started or woke (account/answered). In the transaction that takes the
 * event. Nearly always nobody waits on that sign-in, which one read of the index says.
 */
function hear(
  sql: SqlStorage,
  { accountId, about, waited, answeredAt }: Ingest.AccountAnsweredEvent,
  now: number,
): void {
  LimitLiftedSql.removePast(sql, now);
  const on = about.kind + ":" + about.id;
  const resets = ListingSql.selectLimitResets(
    sql,
    on,
    now + SOON_OVER_MS,
    MAX_RESETS,
  );
  if (resets.length === 0) return;
  for (const until of resets) {
    const ref = { about: on, until };
    const { triedAt, toldAt } = LimitLiftedSql.answered(sql, ref, answeredAt);
    const holdsUntil = (last: number | null): number =>
      last === null ? now : Math.max(now, last + EVERY_MS);
    // It waited as they do and got through. Told already within the hour, they aren't all woken again: one tries after it.
    if (waited === until && holdsUntil(toldAt) === now)
      QueueSql.enqueue<LimitTellMessage>(
        sql,
        { type: "limit/tell", ...ref, at: answeredAt, by: accountId, after: 0 },
        { ...FOREGROUND, scheduled: now + HOLDS_MS },
      );
    else
      QueueSql.ensure<LimitTryMessage>(
        sql,
        { type: "limit/try", ...ref },
        {
          ...FOREGROUND,
          scheduled: holdsUntil(waited === until ? toldAt : triedAt),
        },
      );
  }
}

const word = (
  agentId: number,
  until: number,
  at: number,
): Inbound.LimitPassedMessage => ({ kind: "limit/passed", agentId, until, at });

/** Ask the next of them past `after`; nobody left: the answer stands, and the next one has it tried again. */
async function ask(
  { env, sql }: Tenant.Context,
  limit: LimitLiftedSql.Val,
  after: number,
  asked: number,
  now: number,
): Promise<void> {
  const { about, until, answeredAt } = limit;
  const agent = ListingSql.selectLimitTrier(sql, limit, answeredAt, after);
  if (agent === undefined) return;
  await env.SessionMovedQueue.send(word(agent, until, answeredAt));
  LimitLiftedSql.setTried(sql, limit, { id: agent, at: now });
  QueueSql.enqueue<LimitLookMessage>(
    sql,
    { type: "limit/look", about, until, agent, at: now, asked: asked + 1 },
    { ...FOREGROUND, scheduled: now + COMES_UP_MS },
  );
}

async function receiveTry(
  context: Tenant.Context,
  message: LimitTryMessage,
): Promise<void> {
  const now = Date.now();
  const limit = LimitLiftedSql.select(context.sql, message);
  if (limit === undefined || limit.until <= now + SOON_OVER_MS) return;
  const { answeredAt, triedAt, toldAt } = limit;
  // They've all been told since that answer.
  if (toldAt !== null && toldAt >= answeredAt) return;
  if (triedAt !== null) {
    // Tried since the answer already.
    if (triedAt >= answeredAt) return;
    if (now < triedAt + EVERY_MS) {
      QueueSql.ensure<LimitTryMessage>(context.sql, message, {
        ...FOREGROUND,
        scheduled: triedAt + EVERY_MS,
      });
      return;
    }
  }
  await ask(context, limit, 0, 0, now);
}

async function receiveLook(
  context: Tenant.Context,
  { agent, at, asked, ...ref }: LimitLookMessage,
): Promise<void> {
  const now = Date.now();
  const { sql } = context;
  const limit = LimitLiftedSql.select(sql, ref);
  if (limit === undefined || limit.triedId !== agent || limit.triedAt !== at)
    return;
  const row = ListingSql.select(sql, agent);
  if (row === undefined) return;
  const { run } = row;
  const moved = run.state !== "asleep" || (run.since ?? 0) >= at;
  // How often a try is refused says whether an hour between them is right. One that its machine couldn't bring up is
  // asleep again too.
  console.info(
    "limit-lifted: tried",
    agent,
    !moved
      ? "never came up"
      : run.state === "asleep" && run.cause === "limit"
        ? "asleep on a limit again"
        : "got through or still at it",
  );
  if (moved) return;
  // It doesn't count: another is asked now, or at the next answer.
  LimitLiftedSql.setTried(sql, ref, null);
  if (
    asked < MAX_ASKED &&
    limit.until > now + SOON_OVER_MS &&
    (limit.toldAt === null || limit.toldAt < limit.answeredAt)
  )
    await ask(context, limit, agent, asked, now);
}

async function receiveTell(
  { env, sql }: Tenant.Context,
  message: LimitTellMessage,
): Promise<void> {
  const { until, at, by, after } = message;
  if (after === 0) {
    const now = Date.now();
    const limit = LimitLiftedSql.select(sql, message);
    if (limit === undefined) return;
    if (limit.toldAt !== null && now < limit.toldAt + EVERY_MS) return;
    const run = ListingSql.select(sql, by)?.run;
    // Refused after all: that answer proved nothing.
    if (
      run?.state === "asleep" &&
      run.cause === "limit" &&
      (run.since ?? 0) >= at
    )
      return;
  }
  const waiting = ListingSql.selectLimitWaits(sql, message, after, PAGE);
  const last = waiting.at(-1);
  if (last === undefined) return;
  await env.SessionMovedQueue.sendBatch(
    waiting.map((agent) => ({ body: word(agent, until, at) })),
  );
  // Once they're sent: a send that failed is tried again, and mustn't find them told.
  if (after === 0) LimitLiftedSql.setTold(sql, message, Date.now());
  if (waiting.length === PAGE)
    QueueSql.enqueue<LimitTellMessage>(
      sql,
      { ...message, after: last },
      FOREGROUND,
    );
}

async function receiveLimitLiftedMessage(
  { context }: Queue.ReceiveAccess<Tenant.Context>,
  message: LimitLiftedMessage,
): Promise<void> {
  switch (message.type) {
    case "limit/try":
      return await receiveTry(context, message);
    case "limit/look":
      return await receiveLook(context, message);
    case "limit/tell":
      return await receiveTell(context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

export type { LimitLiftedMessage as Message };
export {
  COMES_UP_MS,
  EVERY_MS,
  HOLDS_MS,
  PAGE,
  hear,
  limitLiftedPolicies as policies,
  receiveLimitLiftedMessage as receive,
};
