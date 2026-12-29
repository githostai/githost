// The Inbox's timeline aspect: a message this Inbox takes is kept in the timeline of each agent at
// either end, at that agent's home Tenant (tenant/timeline/). keep() writes the copies to the outbox
// in the message's own transaction; timeline/send carries them, one home a turn.
//
// When the agent's session acknowledges a delivery that carried a message, hear() tells its home the
// same way, so its stream says when, and in which session, it heard each note.
//
// Bounds: one message makes at most two rows (the sender's home, if it's an agent, and this
// account's, if it's an agent); a `send` to five recipients is five messages, each in its own
// recipient's Inbox, so this Inbox writes at most two rows for any one request. timeline/send makes
// one call a turn (POST /timeline/messages, at most Timeline.MAX_RECORD messages of at most
// Timeline.MAX_TEXT bytes each, the message caps), and queues its successor while rows are left.
import { failureLine } from "@githost/lib/failure-line";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Timeline from "../../tenant/timeline/timeline.ts";
import type * as Ctx from "../inbox-context.ts";
import type * as Inbox from "../inbox.ts";
import * as TimelineSql from "./timeline-sql.ts";

/** timeline/send: carry one home's waiting copies. Must not be lost; 1 subrequest. */
interface SendMessage {
  readonly type: "timeline/send";
}

/** Send at `at`, or sooner if a send already waits: the outbox says what there is to carry. */
function sendAt(sql: Ctx.Context["sql"], at: number, failing?: true): void {
  QueueSql.ensure<SendMessage>(
    sql,
    { type: "timeline/send" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: at, failing },
  );
}

/**
 * What drops a home's copies: it's gone (404, 410), or they won't fit (413, 422). Anything else,
 * a seal refused during a key rotation (401, 403) or a limit (429) among them, is asked again.
 */
const DROPPED: readonly number[] = [404, 410, 413, 422];
/** How long a home that didn't answer waits before it's asked again. */
const RETRY_MS = 60_000;

const sendPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "tidying",
  why:
    "A message is kept in its agents' timelines only by this: lost, a supervisor reads a " +
    "conversation with a gap in it. A home that doesn't answer, or refuses for now, is asked again " +
    "after RETRY_MS; one that's gone (404, 410), or that they won't fit (413, 422), has its rows " +
    "dropped. Never thrown.",
  cost: 1,
  rows: { read: 40, written: 7 },
};

/** One message as it was taken, with where each end is homed. */
interface Kept {
  readonly id: string;
  readonly at: number;
  readonly from: {
    readonly id: number;
    readonly kind: Inbox.Sender["kind"];
    readonly home: number;
    /** The program a person sent it through (Inbox.Sender's via). */
    readonly via?: string | undefined;
  };
  readonly to: { readonly id: number; readonly home: number };
  readonly text: string;
  readonly session: string | null;
  /** Whether it steers its recipient: from a person, or an agent above it in its chain. */
  readonly steering: boolean;
  /** Its sender said it can't go on without an answer, or (false) takes back the one it asked for. */
  readonly asks?: boolean | undefined;
  /** Which of its recipient's questions it answers (threads-ops answersOf). */
  readonly answers?: string | undefined;
  readonly covers?: number | undefined;
}

/**
 * The copies of one message, for each end that's an agent, and the send armed. Call inside the
 * message's transaction. A message a person sent through their connector is that person's word
 * (the connector's id is theirs), kept as theirs: it belongs in the agent's stream like any other.
 */
function keep(context: Ctx.Context, k: Kept): void {
  keepCopies(context, k, isAgentId(k.to.id));
}

/** The sender's own copy alone, of a message its recipient never sees (blocked-ops.ts). */
function keepSent(context: Ctx.Context, k: Kept): void {
  keepCopies(context, k, false);
}

function keepCopies(context: Ctx.Context, k: Kept, received: boolean): void {
  const sql = context.sql;
  const toAgent = isAgentId(k.to.id);
  const toKind: Timeline.AccountKind = toAgent ? "agent" : "user";
  const fromKind: Timeline.AccountKind =
    k.from.kind === "agent" ? "agent" : "user";
  const base = {
    id: k.id,
    at: k.at,
    fromId: k.from.id,
    fromKind,
    toId: k.to.id,
    toKind,
    text: k.text,
    session: k.session,
    via: k.from.via ?? null,
  };
  let kept = false;
  if (k.from.kind === "agent") {
    TimelineSql.insertOut(sql, k.from.home, {
      kind: "message",
      recorded: {
        ...base,
        accountId: k.from.id,
        direction: "sent",
        steering: false,
        ...(k.asks === undefined ? {} : { asks: k.asks }),
      },
    });
    kept = true;
  }
  // A retired agent's Inbox keeps nothing (deliverIn): the heir's own Inbox keeps what it's passed.
  if (received && context.entity.retiredAt === null) {
    TimelineSql.insertOut(sql, k.to.home, {
      kind: "message",
      recorded: {
        ...base,
        accountId: k.to.id,
        direction: "received",
        steering: k.steering,
        ...(k.answers === undefined ? {} : { answers: k.answers }),
        ...(k.covers === undefined ? {} : { covers: k.covers }),
      },
    });
    kept = true;
  }
  if (kept) sendAt(sql, k.at);
}

/**
 * The agent heard message `id` (its delivery was acknowledged): told to its home, after the
 * message's own copy, in the same outbox. Call inside the ack's transaction.
 */
function hear(context: Ctx.Context, home: number, heard: Timeline.Heard): void {
  TimelineSql.insertOut(context.sql, home, { kind: "heard", heard });
  sendAt(context.sql, heard.at);
}

/** timeline/send: the oldest waiting home's copies, one call; the rest wait for the successor. */
async function send(access: Queue.ReceiveAccess<Ctx.Context>): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const now = context.ports.now();
  const batch = TimelineSql.selectBatch(sql, Timeline.MAX_RECORD);
  if (batch === null) return;
  // What's written while this runs queues its own send.
  let next = batch.more ? now : undefined;
  let failing: true | undefined;
  const messages = batch.rows.flatMap((r) =>
    r.out?.kind === "message" ? [r.out.recorded] : [],
  );
  const heard = batch.rows.flatMap((r) =>
    r.out?.kind === "heard" ? [r.out.heard] : [],
  );
  try {
    // Rows that don't fit go unsent; when none fits, there's nothing to ask the home.
    if (messages.length > 0 || heard.length > 0)
      await context.ports.tenant.recordMessages(batch.homeId, {
        messages,
        heard,
      });
    storage.transactionSync(() =>
      TimelineSql.deleteOut(
        sql,
        batch.rows.map((r) => r.seq),
      ),
    );
  } catch (error) {
    if (error instanceof HttpError && DROPPED.includes(error.status)) {
      // The home refused them (it's gone, or they don't fit): asking again won't change that.
      console.warn(
        failureLine("inbox timeline: a home refused its copies", error),
      );
      storage.transactionSync(() =>
        TimelineSql.deleteOut(
          sql,
          batch.rows.map((r) => r.seq),
        ),
      );
    } else {
      console.warn(failureLine("inbox timeline: a home didn't answer", error));
      next = now + RETRY_MS;
      failing = true;
    }
  }
  if (next !== undefined) sendAt(sql, next, failing);
}

export type { Kept, SendMessage };
export { hear, keep, keepSent, send, sendPolicy };
