// The threads aspect's ops: a notification arriving (`POST /deliver`), a message, and reads.
//
// A delivery is idempotent by its event. A repository's notification (or a subject with no
// repository: a session's goal, a message) goes into its subject's slot, and nothing reaches the
// threads until slots/settle fires it; an account notice is its own thread at once. Every write is
// one transaction; nothing here awaits.
import { failureLine } from "@githost/lib/failure-line";
import * as MentionsOps from "../mentions/mentions-ops.ts";
import type * as Queue from "@githost/lib/queue";
import { PRIORITY_BACKGROUND, PRIORITY_FOREGROUND } from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Inbound from "@githost/lib/inbound";
import { goalMessageId } from "@githost/lib/inbound";
import { messageEnds } from "@githost/directory/blocks";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import {
  isInt,
  isIntOrNull,
  isObject,
  isStr,
} from "../../tenant/tenant-parse.ts";
import { agentPage } from "../../provenance/session.ts";
import type * as Ctx from "../inbox-context.ts";
import {
  isSubjectType,
  parseText,
  repoRefOf,
  subjectOf,
} from "../inbox-json.ts";
import { HEARD, PENDING_MOST } from "../inbox-routes.ts";
import type * as Inbox from "../inbox.ts";
import * as ChainSql from "../chain/chain-sql.ts";
import * as GoneOps from "../gone/gone-ops.ts";
import * as InvolvedSql from "../involved/involved-sql.ts";
import * as MutesSql from "../mutes/mutes-sql.ts";
import * as PushOps from "../push/push-ops.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as SendsOps from "../../sends/sends-ops.ts";
import * as Asks from "../slots/asks.ts";
import * as SlotsOps from "../slots/slots-ops.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as WakeOps from "../wake/wake-ops.ts";
import * as TimelineOps from "../timeline/timeline-ops.ts";
import * as ThreadsSql from "./threads-sql.ts";

/**
 * Threads one turn of marking read reads at most: what the request marks, and each turn of
 * threads/read after it. Each is its thread and its slot.
 */
const READ_PAGE = 50;

/**
 * Marking read up to a time, past the request's page: a turn at a time until none is left, each as
 * the request asked it (its time, its repository, and the scope of the credential that asked).
 */
interface ReadMessage {
  readonly type: "threads/read";
  readonly lastReadAt: number;
  readonly repoId: number | null;
  readonly scope: Inbox.Scope | null;
  /** When it was asked: each thread is read as of then. */
  readonly at: number;
}

const readPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "tidying",
  why:
    "Someone marked everything read: what one request didn't reach would stay unread with nothing to " +
    "mark it later. Queued because it's a page at a time; it can throw only on a bug.",
  cost: 0,
  // A page of READ_PAGE threads and their slots, and the next turn queued: measured, 501 read and
  // 202 written. An agent's own tells each comment on them that it's read: its items.
  rows: {
    read: 540,
    written: 216,
    each: { ...HEARD, most: READ_PAGE * PENDING_MOST },
  },
};

/** Threads one turn of undoing that walks at most: each is its thread, and its slot where that marked it read. */
const UNREAD_PAGE = 50;

/** Undoing it, past the request's page (githost#157): the threads updated before `cursor`, a turn at a time. */
interface UnreadMessage {
  readonly type: "threads/unread";
  /** When what's undone was asked: the threads it read say so. */
  readonly at: number;
  readonly cursor: ThreadsSql.ListAt | null;
  readonly scope: Inbox.Scope | null;
}

const unreadPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "tidying",
  why:
    "Someone took back marking everything read: what one request didn't reach would stay read, and a question in it " +
    "off their Home. Queued because it's a page at a time; it can throw only on a bug.",
  cost: 0,
  rows: { read: 800, written: 220 },
};

/**
 * A person wrote to this agent, which answers to them: their own Inbox hears it, and reads what the
 * agent had sent them (githost#632).
 */
interface AnsweredMessage {
  readonly type: "threads/answered";
  readonly personId: number;
  /** When they wrote: what came after isn't answered. */
  readonly at: number;
  /** When the page they wrote on was drawn, if it showed them what the agent had sent. */
  readonly shownAt?: number | undefined;
  /** The one message of the agent's they wrote under, if they were shown that one alone. */
  readonly answers?: string | undefined;
}

const answeredPolicy: Queue.TypePolicy = {
  kind: "may-be-dropped",
  why:
    "Lost, a message they answered stays unread until they open it or write again, and a question they answered stays " +
    "on their Home until the agent reads the answer. Queued so that " +
    "sending never waits on, or fails for, the sender's own Inbox.",
  cost: 1,
  rows: { read: 10, written: 5 },
};

/** threads/answered: one call, to the person's Inbox. */
async function tellAsker(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: AnsweredMessage,
): Promise<void> {
  const { entity, ports } = access.context;
  await ports.asker.answered(message.personId, {
    from: entity.accountId,
    at: message.at,
    shownAt: message.shownAt,
    answers: message.answers,
  });
}

/**
 * This person pressed Done where agents had asked them something: the questions are closed without an answer, on every
 * page, and each agent hears so (githost#886).
 */
interface ClosedMessage {
  readonly type: "threads/closed";
  readonly tenantId: number;
  readonly repoId: number;
  readonly number: number;
}

const closedPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "waiting",
  why:
    "Lost, an agent waits for an answer its person has said they won't give, and Home goes on asking them. Queued so " +
    "that Done never waits on, or fails for, the repository's Tenant. A call that fails throws, and the drain tries it again.",
  cost: 1,
  rows: { read: 1, written: 1 },
};

/**
 * Done on `key`, in its write: what agents asked there is closed. The slot holds the newest question alone, which may
 * be a person's, so the Tenant says whose there are; one already answered has nothing to close.
 */
function closeAsked(context: Ctx.Context, key: string): void {
  const row = SlotsSql.select(context.sql, key);
  if (row === undefined) return;
  const now = SlotsSql.heldOf(row.now);
  if (Asks.awaited(now) === undefined) return;
  const number = subjectOf(parseText(row.subject))?.number;
  const repo = repoRefOf(parseText(row.repo ?? "null"));
  if (number === undefined || repo === undefined) return;
  const { tenantId, repoId } = repo;
  QueueSql.enqueue<ClosedMessage>(
    context.sql,
    { type: "threads/closed", tenantId, repoId, number },
    { priority: PRIORITY_FOREGROUND },
  );
}

/** threads/closed: one call, to the Tenant that keeps the questions. */
async function tellClosed(
  { context: { entity, ports } }: Queue.ReceiveAccess<Ctx.Context>,
  { tenantId, repoId, number }: ClosedMessage,
): Promise<void> {
  await ports.tenant.closeQuestions(tenantId, entity.accountId, {
    asker: null,
    on: { repoId, number },
  });
}

/**
 * Someone wrote to this agent, which has never called its Inbox: auth starts it, if it has never been at work and
 * they may (githost#813).
 */
interface StartMessage {
  readonly type: "threads/start";
  readonly message: string;
  readonly by: Inbound.ModStartPerson;
  readonly byOwner: number | null;
  readonly at: number;
  readonly attempt: number;
}

const startPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "waiting",
  why:
    "Lost, an agent that has never run would leave what was written to it unread until somebody pressed Start. " +
    "Queued so that sending never waits on, or fails for, the start. Schedules its own retry, until it's sent; never throws.",
  cost: 1,
  // Its own message, taken off the queue once it's done; a retry's is the queue's to count.
  rows: { read: 1, written: 1 },
};

/**
 * threads/start: one send to auth's queue, which answers a repeat as it did the first. Tried until it goes, a minute
 * on, doubling, at most half an hour: auth starts nothing for an agent that has been at work since.
 */
async function askStart(
  access: Queue.ReceiveAccess<Ctx.Context>,
  m: StartMessage,
): Promise<void> {
  const { entity, ports, sql } = access.context;
  try {
    await ports.starts.send({
      kind: "message-start",
      key: "m" + m.message,
      agentId: entity.accountId,
      message: m.message,
      by: m.by,
      byOwner: m.byOwner,
      at: m.at,
    });
  } catch (error) {
    console.error(
      failureLine(
        `threads/start: asking for a start of agent ${String(entity.accountId)} failed, try ${String(m.attempt)}`,
        error,
      ),
    );
    QueueSql.enqueue<StartMessage>(
      sql,
      { ...m, attempt: m.attempt + 1 },
      {
        priority: PRIORITY_BACKGROUND,
        scheduled:
          ports.now() +
          Math.min(60_000 * 2 ** Math.min(m.attempt - 1, 5), 1_800_000),
        failing: true,
      },
    );
  }
}

/** `POST /answered`'s body. */
function answeredOf(
  body: Readonly<Record<string, unknown>>,
): Inbox.AnsweredBody {
  if (
    !isInt(body.from) ||
    !isInt(body.at) ||
    (body.shownAt !== undefined && !isInt(body.shownAt)) ||
    (body.answers !== undefined && !isStr(body.answers))
  )
    return contract("answered takes {from, at, shownAt?, answers?}");
  return {
    from: body.from,
    at: body.at,
    shownAt: body.shownAt,
    answers: body.answers,
  };
}

/**
 * `POST /answered`: the owner wrote to `from`, so what it had sent them is read. Only what a session
 * of theirs was handed, or the page they wrote on showed them, or the one they wrote under: answering
 * one question mustn't hide another they never saw. Read as of when they wrote, which is before this is told; and when
 * that was is kept, so that a question they'd read before then is known to be answered (answeredAt).
 */
function answered(
  context: Ctx.Context,
  body: Inbox.AnsweredBody,
  now: number,
): void {
  const keys = ThreadsSql.shownFrom(context.sql, body, READ_PAGE);
  // By its key, so it's found however many unread lines are newer.
  const under =
    body.answers === undefined
      ? undefined
      : ThreadsSql.unreadFrom(
          context.sql,
          SlotsOps.messageKey(body.answers),
          body.from,
        );
  readKeys(
    context,
    under === undefined || keys.includes(under) ? keys : [...keys, under],
    Math.min(now, body.at),
  );
  if (body.answers === undefined)
    ThreadsSql.putWroteTo(
      context.sql,
      body.from,
      body.at,
      // The page's word: it can't have been drawn after they wrote on it.
      body.shownAt === undefined ? null : Math.min(body.shownAt, body.at),
    );
  else
    SlotsSql.answer(
      context.sql,
      SlotsOps.messageKey(body.answers),
      body.from,
      body.at,
    );
}

/**
 * When the owner answered `message`, which an agent sent them; null where they haven't (githost#953). What they wrote
 * under one message answers that one, whatever else they'd read. On a page that showed what the agent had sent, it
 * answers all of that. Where nobody knows what they were shown, it answers what they had read by then: one that they
 * open only later isn't answered.
 */
function answeredAt(
  sql: Ctx.Context["sql"],
  message: SlotsSql.SlotRow,
): number | null {
  if (message.answeredAt !== null) return message.answeredAt;
  const sender: unknown =
    message.actor === null ? null : parseText(message.actor);
  const by = isObject(sender) ? sender.accountId : undefined;
  const wrote = isInt(by) ? ThreadsSql.selectWroteTo(sql, by) : undefined;
  if (wrote === undefined) return null;
  if (wrote.shownAt !== null && wrote.shownAt >= message.at)
    return wrote.shownWroteAt;
  if (wrote.at === null || wrote.at < message.at) return null;
  const read = ThreadsSql.selectRead(sql, message.key);
  return read?.unread === 0 &&
    read.lastReadAt !== null &&
    read.lastReadAt <= wrote.at
    ? wrote.at
    : null;
}

/** `POST /subjects/judged`'s body. */
function judgedOf(body: Readonly<Record<string, unknown>>): Inbox.JudgedBody {
  const { repoId, number, from, at, done, gone, closed } = body;
  if (
    !(isInt(repoId) || repoId === null) ||
    !(isInt(number) || number === null) ||
    !isInt(from) ||
    !isInt(at) ||
    typeof done !== "boolean" ||
    (gone !== undefined && gone !== true) ||
    (closed !== undefined && closed !== true)
  )
    return contract(
      "judged takes {repoId, number, from, at, done, gone?, closed?}",
    );
  return { repoId, number, from, at, done, gone, closed };
}

/** Messages about one agent's goals looked through when its goal is called, the newest first: one claim, seldom two. */
const GOAL_MESSAGES = 10;

/**
 * `POST /subjects/judged`: what they'd been told of the goal by `at` is read, and what `from` had written on its
 * issue, answered if the goal is done.
 */
function judged(
  context: Ctx.Context,
  { repoId, number, from, at, done, gone, closed }: Inbox.JudgedBody,
  now: number,
): void {
  // A goal may name a pull request by its number, as an issue's: one number is only ever one of them.
  context.storage.transactionSync(() => {
    // "It says its goal is done", and they've just said whether it is (githost#895). Of an agent that's gone,
    // nobody has.
    if (gone !== true)
      readKeys(
        context,
        SlotsSql.unreadBetween(
          context.sql,
          SlotsOps.messageKey(goalMessageId(from, 0)),
          SlotsOps.messageKey(goalMessageId(from, at)),
          GOAL_MESSAGES,
        ),
        now,
      );
    if (repoId === null || number === null) return;
    for (const type of ["Issue", "PullRequest"])
      SlotsOps.judgedElsewhere(
        context,
        String(repoId) + "|" + type + "|" + String(number),
        { from, at, done, gone: gone === true, closed: closed === true },
        now,
      );
  });
}

/** `POST /threads/read`: a page now, and the rest a turn at a time. */
function readUpTo(
  context: Ctx.Context,
  body: Inbox.ReadBody,
  now: number,
  scope: Inbox.Scope | null,
): void {
  context.storage.transactionSync(() => {
    // Kept for undoing it, the last one only: when, and how far back what it read goes.
    ThreadsSql.setMark(context.sql, READ_AT, now);
    ThreadsSql.setMark(context.sql, READ_FROM, body.lastReadAt);
    readPage(context, {
      type: "threads/read",
      lastReadAt: body.lastReadAt,
      repoId: body.repoId,
      scope,
      at: now,
    });
  });
}

/** Marks: when everything was last marked read, how far back that went, and which one was undone. */
const READ_AT = "read-all:at";
const READ_FROM = "read-all:from";
const READ_UNDONE = "read-all:undone";

/**
 * `POST /threads/unread`: what the last `POST /threads/read` marked read is unread again, and what it asked is ready
 * again (githost#157). What was read before it, or put away since, stays so. A page now, and the rest a turn at a time.
 */
function undoRead(
  context: Ctx.Context,
  at: number,
  now: number,
  scope: Inbox.Scope | null,
): void {
  context.storage.transactionSync(() => {
    if (ThreadsSql.selectMark(context.sql, READ_AT) !== at)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message:
          "That can't be undone any more: something was marked read after it, or it's undone already.",
      });
    ThreadsSql.setMark(context.sql, READ_AT, 0);
    ThreadsSql.setMark(context.sql, READ_UNDONE, at);
    unreadPage(
      context,
      { type: "threads/unread", at, cursor: null, scope },
      now,
    );
  });
}

/** threads/unread: the next page. */
function unreadRest(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: UnreadMessage,
): Promise<void> {
  const context = access.context;
  context.storage.transactionSync(() =>
    unreadPage(context, message, context.ports.now()),
  );
  return Promise.resolve();
}

/** One page of them unread again, and the next queued when this one was full. Call inside a transaction. */
function unreadPage(context: Ctx.Context, m: UnreadMessage, now: number): void {
  const { keys, next } = ThreadsSql.readAt(
    context.sql,
    m.at,
    ThreadsSql.selectMark(context.sql, READ_FROM) ?? 0,
    m.cursor,
    m.scope,
    UNREAD_PAGE,
  );
  for (const key of keys) SlotsOps.unread(context, key, now);
  if (next !== null)
    QueueSql.enqueue(
      context.sql,
      { ...m, cursor: next },
      { priority: PRIORITY_BACKGROUND, scheduled: now },
    );
}

/** threads/read: the next page. */
function readRest(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: ReadMessage,
): Promise<void> {
  const context = access.context;
  context.storage.transactionSync(() => readPage(context, message));
  return Promise.resolve();
}

/**
 * One page read, and the next queued when this one was full; none once it's undone. Call inside a transaction.
 */
function readPage(context: Ctx.Context, m: ReadMessage): void {
  if (ThreadsSql.selectMark(context.sql, READ_UNDONE) === m.at) return;
  const read = ThreadsSql.readUpTo(
    context.sql,
    m.lastReadAt,
    m.repoId,
    m.at,
    m.scope,
    READ_PAGE,
  );
  const from = Math.min(...read.map((r) => r.updatedAt));
  if (
    ThreadsSql.selectMark(context.sql, READ_AT) === m.at &&
    from < (ThreadsSql.selectMark(context.sql, READ_FROM) ?? 0)
  )
    ThreadsSql.setMark(context.sql, READ_FROM, from);
  const keys = read.map((r) => r.key);
  SlotsOps.readSubjects(context, keys, m.at);
  if (keys.length === READ_PAGE)
    QueueSql.enqueue(context.sql, m, {
      priority: PRIORITY_BACKGROUND,
      scheduled: context.ports.now(),
    });
}

/** The most a message may be, in UTF-8 bytes: it's delivered whole. */
const MAX_TEXT = 16_384;
/** A message's title: its first line, cut to this. */
const MESSAGE_TITLE_MAX = 72;
/** Subjects one `POST /subjects/read` names at most. */
const MAX_SUBJECTS = 100;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** `POST /deliver`, in one transaction. `blocked`: it's from somebody this Inbox's owner blocks (blocked-ops.ts). */
function deliver(
  context: Ctx.Context,
  delivery: Inbox.Delivery,
  blocked: boolean,
): void {
  const t = context.ports.now();
  context.storage.transactionSync(() => {
    deliverIn(context, delivery, t, { blocked });
  });
}

/**
 * A line from somebody this Inbox's owner blocks (githost/githost#1176): nobody is told of it. What it makes so of
 * something this Inbox already holds is kept, so what it says of that later is right, and of what it was told before,
 * words taken back or changed since go: the new ones aren't shown. An account notice is let go whole.
 */
function deliverBlocked(
  context: Ctx.Context,
  d: Inbox.Delivery,
  t: number,
): void {
  if (d.subject.type === "AccountNotice") return;
  if (d.rewrite === true) {
    const { state } = d;
    if (state === null) return;
    const now = Object.fromEntries(Object.keys(state.now).map((k) => [k, ""]));
    SlotsOps.rewrite(context, { ...d, state: { ...state, now } }, t);
    return;
  }
  if (d.quiet === true) {
    SlotsOps.quiet(context, d, t);
    return;
  }
  // Search finds what they're both on, as the page itself does.
  if (d.involved !== null && d.repo !== null) {
    InvolvedSql.keep(context.sql, d.repo.repoId, d.involved);
    RetentionOps.arm(context, t);
  }
  if (d.reason !== null) SlotsOps.follow(context, d);
}

/**
 * A delivery applied inside the caller's transaction (`deliver`'s, or the stream aspect's batch).
 */
function deliverIn(
  context: Ctx.Context,
  delivery: Inbox.Delivery,
  t: number,
  {
    kept = false,
    blocked = false,
  }: {
    /** A retired agent's Inbox keeps it all the same: whoever stands in was refused it (HandoffOps.keep). */
    readonly kept?: boolean | undefined;
    /** It's from somebody this Inbox's owner blocks. */
    readonly blocked?: boolean | undefined;
  } = {},
): void {
  const sql = context.sql;
  // A retired agent's Inbox too: it still has what it was told before.
  if (delivery.stands !== undefined) {
    GoneOps.apply(context, delivery, delivery.stands, t);
    return;
  }
  // What it was told is over: not yet handed on, it isn't to be (handoff-ops.ts).
  if (delivery.quiet === true && delivery.subject.type === "Session") {
    SlotsOps.quiet(context, delivery, t);
    return;
  }
  // A retired agent keeps nothing new: what was addressed to it has gone on (heir-ops.ts). What it still holds, not
  // handed on yet, follows the text and what's so, or its heir would be handed words their author took back (githost#1174).
  if (
    context.entity.retiredAt !== null &&
    !kept &&
    delivery.rewrite !== true &&
    (delivery.quiet !== true ||
      delivery.subject.type === "PermissionAsk" ||
      delivery.subject.type === "AccountNotice")
  )
    return;
  if (GoneOps.isLate(context, delivery)) return;
  // Something over is still over, and what somebody may do is theirs to know whoever changed it.
  if (blocked && delivery.settled !== true && delivery.yours !== true) {
    deliverBlocked(context, delivery, t);
    return;
  }
  // Muted or not: what's held still follows the text. It isn't remembered as seen: one that comes again
  // changes nothing (its version says), most who get one hold nothing, and an heir's own copy mustn't
  // stop the one that follows a line passed on to it.
  if (delivery.rewrite === true) {
    SlotsOps.rewrite(context, delivery, t);
    return;
  }
  // The same holds of one that tells nobody anything.
  if (delivery.quiet === true && delivery.subject.type !== "AccountNotice") {
    SlotsOps.quiet(context, delivery, t);
    return;
  }
  // One push can match several of one principal's watches: each is its own delivery of the event.
  const d =
    delivery.watch === null
      ? delivery
      : { ...delivery, event: delivery.event + "#" + delivery.watch.watchId };
  // A message has one version and a slot of its own, kept far longer than an event is remembered: one
  // that comes again changes nothing there, so its event isn't written down too.
  if (d.subject.type !== "Message") {
    if (ThreadsSql.seenHas(sql, d.event, t)) return;
    ThreadsSql.seenAdd(sql, d.event, t);
  }
  RetentionOps.arm(context, t);
  if (d.involved !== null && d.repo !== null)
    InvolvedSql.keep(sql, d.repo.repoId, d.involved);
  // The actor's look, alone or riding on its snapshot.
  if (d.look) {
    if (d.repo !== null) SlotsOps.look(context, d, t);
    return;
  }
  if (d.reason === null) return;
  if (
    d.repo !== null ||
    d.subject.type === "Session" ||
    d.subject.type === "Message" ||
    d.subject.type === "TranscriptAsk" ||
    d.subject.type === "KeyAsk" ||
    d.subject.type === "PermissionAsk" ||
    d.subject.type === "OrganizationInvitation"
  ) {
    // Muted: nothing waits, nothing is told, but for what they asked for by name.
    const key = SlotsOps.keyOf(d);
    if (
      !SlotsOps.isAnswer(d.reason) &&
      MutesSql.isMuted(sql, key, d.repo?.repoId ?? null, t)
    )
      return;
    SlotsOps.deliver(context, d, d.reason, t);
    // A mention of an agent waits for its session to take it in, then its comment hears it was heard.
    MentionsOps.pend(context, key, d);
    return;
  }
  // An account notice is its own thread, keyed by its event; one that names its cause (`id`) folds
  // with the others of that cause into one (foldNotice), and one that says its cause is over settles
  // that line, if there is one (settleNotice).
  if (d.subject.id !== undefined && d.settled === true) {
    ThreadsSql.settleNotice(sql, {
      key: "account|" + d.subject.type + "|" + d.subject.id,
      title: d.subject.title,
      url: d.subject.url,
      at: d.at,
      actor: d.actor?.accountId,
    });
    return;
  }
  if (d.subject.id !== undefined) {
    const folds = {
      key: "account|" + d.subject.type + "|" + d.subject.id,
      repo: null,
      subject: d.subject,
      reason: d.reason,
      at: d.at,
      actor: d.actor,
      relation: null,
      role: null,
      retiredMentionId: d.retiredMentionId,
      retiredMentionAt: null,
      watch: null,
    };
    ThreadsSql.foldNotice(sql, folds, d.quiet !== true);
    PushOps.notice(context, d, folds.key);
    return;
  }
  const write = {
    key: "account|" + d.subject.type + "|" + d.event,
    repo: null,
    subject: d.subject,
    reason: d.reason,
    at: d.at,
    actor: d.actor,
    relation: null,
    role: null,
    retiredMentionId: d.retiredMentionId,
    retiredMentionAt: null,
    watch: null,
  };
  ThreadsSql.insertNotice(sql, write, d.quiet !== true);
}

/** The first line with words on it, cut to MESSAGE_TITLE_MAX. */
function messageTitle(text: string): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ?? "";
  return line.length <= MESSAGE_TITLE_MAX
    ? line
    : line.slice(0, MESSAGE_TITLE_MAX - 1).trimEnd() + "…";
}

/** `POST /messages`'s body. */
function messageOf(body: Readonly<Record<string, unknown>>): Inbox.MessageBody {
  if (
    !isStr(body.text) ||
    body.text.trim() === "" ||
    new TextEncoder().encode(body.text).length > MAX_TEXT
  )
    throw new HttpError({
      status: 422,
      type: "text",
      message:
        "text is 1 to " +
        String(MAX_TEXT) +
        " bytes; put longer in a file or an issue and send its link",
    });
  if (!isIntOrNull(body.repoId))
    return contract("repoId must be an id or null");
  if (body.shownAt !== undefined && !isInt(body.shownAt))
    return contract("shownAt must be a time");
  if (body.answers !== undefined && !isStr(body.answers))
    return contract("answers must be a message's id");
  if (body.sentId !== undefined && !isStr(body.sentId))
    return contract("sentId must be a string");
  return {
    text: body.text,
    repoId: body.repoId,
    ...(typeof body.asks === "boolean" ? { asks: body.asks } : {}),
    ...(body.shownAt === undefined ? {} : { shownAt: body.shownAt }),
    ...(body.answers === undefined ? {} : { answers: body.answers }),
    ...(body.sentId === undefined
      ? {}
      : { sentId: SendsOps.parseId(body.sentId) }),
  };
}

/**
 * Where a message's recipient is homed (`home`, the directory's root: an agent's owner, a person
 * themself), which keeps the message in its timeline when it's an agent.
 */
type Reachable = {
  readonly home: number;
  /** The recipient, or whoever it belongs to, blocks the sender (blocked-ops.ts). */
  readonly blocked: boolean;
};

/**
 * Who may message whom: anyone, any account (a person or an agent) to any other, or to itself (an
 * agent's session to its own next one, as a handover). githost draws no line by owner, tree, role or
 * shared repository (githost#105, the owner's: on githost every agent can message every agent; a
 * line is something a person chooses, not a default). Only one that can't hear is refused (404), with why, which
 * the account's own page says to anyone: an organization, or a revoked agent. The directory says so, and whether the sender is blocked (1).
 */
async function requireMessageable(
  context: Ctx.Context,
  senderId: number,
): Promise<Reachable> {
  const ends = await messageEnds(
    context.directory,
    context.entity.accountId,
    senderId,
  );
  if (ends === undefined)
    return noOne(
      isAgentId(context.entity.accountId)
        ? "That agent has been revoked, so nothing sent to it arrives. Restoring it lets it be written to again"
        : "An organization can't be sent messages. Write to one of its people",
    );
  return { home: ends.root, blocked: ends.blocked };
}

/** Nobody would hear a message sent here, and why. */
const noOne = (why: string): never => {
  throw new HttpError({ status: 404, type: "not-found", message: why });
};

/**
 * The id a message sent with `sentId` has, null without one (githost/githost#858): the same each time its sender
 * sends it to `to`, so the message itself says whether an earlier send arrived, and nothing else is kept. Nobody
 * else's send comes to it. Whom it was sent to is in it, as one agent may stand in for two it was sent to.
 */
async function sentAs(
  sender: Inbox.Sender,
  to: number,
  sentId: string | undefined,
): Promise<string | null> {
  if (sentId === undefined) return null;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([sender.id, to, sentId])),
  );
  return [...new Uint8Array(digest, 0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Which of the agent's questions a message answers, by what its writer was shown (githost#955): the one they wrote
 * under alone, or all from before their page was drawn, which can't be after they wrote on it. Where nobody knows
 * what they were shown, neither is said.
 */
const answersOf = (
  m: Pick<Inbox.MessageBody, "answers" | "shownAt">,
  at: number,
): Pick<Inbox.Subject, "answers" | "covers"> =>
  m.answers !== undefined
    ? { answers: m.answers }
    : m.shownAt !== undefined
      ? { covers: Math.min(m.shownAt, at) }
      : {};

const newMessageId = (): string =>
  [...crypto.getRandomValues(new Uint8Array(8))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/**
 * A message from `sender` to this Inbox's owner: one slot of its own (subject Message, keyed by its
 * id), settled like a comment, its whole text in the line. Mutes apply.
 */
function message(
  context: Ctx.Context,
  sender: Inbox.Sender,
  m: Inbox.MessageBody,
  how: Reachable,
  /** The retired agent it was sent to; null for one sent here. */
  meantFor: number | null = null,
  /** The id it already has, passed on or sent with an id of its sender's (`sentAs`): the same one again changes nothing. */
  given: string | null = null,
  /** When it was written, when it's passed on later than that. */
  written?: number,
): Inbox.MessageAnswer {
  const id = given ?? newMessageId();
  // Outside its tree, the sender is told only that it may wait, alike whatever the reason; inside,
  // why it won't be taken up now, if it won't (githost#200). Its own handover waits for its next session.
  const answer = (): Inbox.MessageAnswer =>
    SlotsOps.mayWait(context, sender, how.home)
      ? { messageId: id, uncertain: true }
      : {
          messageId: id,
          ...(sender.id === context.entity.accountId
            ? {}
            : WakeOps.waits(
                context,
                sender.id,
                answersTo(context, sender, how.home),
                // An agent's words start only one below it.
                steers(context, sender),
              )),
        };
  const before =
    given === null
      ? undefined
      : SlotsSql.select(context.sql, SlotsOps.messageKey(given));
  if (before !== undefined)
    return {
      ...answer(),
      sentBefore: {
        same: SlotsSql.heldOf(before.now)["message"]?.[0] === m.text,
      },
    };
  // The message and its timeline copies are one write: what's delivered is also kept.
  const at = context.ports.now();
  const about = answersOf(m, at);
  const actor: Inbox.Delivery["actor"] = {
    accountId: sender.id,
    kind: sender.kind === "agent" ? "Bot" : "User",
    ownerId: sender.owner,
    // Who answers for the sender may ask whether it was read (SlotsOps.messageState).
    ...(sender.kind === "agent" ? { above: [...sender.chain] } : {}),
    // A person's message through a program says so (githost#112).
    ...(sender.kind !== "agent" && sender.via !== undefined
      ? { via: sender.via }
      : {}),
  };
  context.storage.transactionSync(() => {
    deliverIn(
      context,
      {
        event: "message:" + id,
        repo: null,
        subject: {
          type: "Message",
          id,
          title: messageTitle(m.text),
          // The sender's page: who it's from is the way to answer.
          url:
            sender.kind === "agent"
              ? agentPage(sender.login)
              : "/" + sender.login,
          ...about,
        },
        reason: "message",
        involved: null,
        actor,
        retiredMentionId: meantFor,
        ...(written === undefined ? {} : { retiredMentionAt: written }),
        watch: null,
        state: { v: 1, now: { message: m.text }, was: { message: "" } },
        look: false,
        admin: false,
        home: how.home,
        at,
      },
      at,
    );
    TimelineOps.keep(context, {
      id,
      at,
      from: {
        id: sender.id,
        kind: sender.kind,
        home: sender.owner ?? sender.id,
        ...(sender.kind !== "agent" && sender.via !== undefined
          ? { via: sender.via }
          : {}),
      },
      to: { id: context.entity.accountId, home: how.home },
      text: m.text,
      session: sender.session,
      steering: steers(context, sender),
      asks: m.asks,
      ...about,
    });
    if (answersTo(context, sender, how.home))
      QueueSql.enqueue(
        context.sql,
        {
          type: "threads/answered",
          personId: sender.id,
          at,
          shownAt: m.shownAt,
          answers: m.answers,
        },
        { priority: PRIORITY_BACKGROUND, scheduled: at },
      );
    // Written to it, not passed on; only a full credential sends one (inbox-domain.ts FULL_CREDENTIAL). One that
    // has called here is at work somewhere, or was, and its wakes are the wake rule's.
    if (
      meantFor === null &&
      isAgentId(context.entity.accountId) &&
      sender.id !== context.entity.accountId &&
      ChainSql.select(context.sql) === undefined
    )
      QueueSql.enqueue<StartMessage>(
        context.sql,
        {
          type: "threads/start",
          message: id,
          by: {
            id: sender.id,
            kind: sender.kind === "agent" ? "agent" : "user",
            login: sender.login,
          },
          byOwner: sender.owner,
          at,
          attempt: 1,
        },
        { priority: PRIORITY_BACKGROUND, scheduled: at },
      );
  });
  return answer();
}

/**
 * Whether a message steers this Inbox's agent (its stream's notes): from a person, or from an agent
 * above it in its chain as its credential last said it, or itself (a handover from its own earlier
 * session). A teammate's or a reader's doesn't.
 */
function steers(context: Ctx.Context, sender: Inbox.Sender): boolean {
  if (sender.kind !== "agent") return true;
  // Its own earlier session, handing over.
  if (sender.id === context.entity.accountId) return true;
  const chain = ChainSql.select(context.sql);
  return chain !== undefined && chain.chain.includes(sender.id);
}

/**
 * Whether `sender` is a person this Inbox's agent answers to: its owner, or up its chain. Before the agent's first call
 * here, nobody has said its chain: then whoever its home is, as an agent may ask before it ever listens.
 */
function answersTo(
  context: Ctx.Context,
  sender: Inbox.Sender,
  home: number,
): boolean {
  if (sender.kind === "agent") return false;
  const chain = ChainSql.select(context.sql);
  return chain === undefined
    ? home === sender.id
    : chain.owner === sender.id || chain.chain.includes(sender.id);
}

/** `POST /threads/read`'s body. */
function readBodyOf(body: Readonly<Record<string, unknown>>): Inbox.ReadBody {
  if (!isInt(body.lastReadAt) || !isIntOrNull(body.repoId))
    return contract("read takes {lastReadAt, repoId}");
  return { lastReadAt: body.lastReadAt, repoId: body.repoId };
}

/** `POST /threads/unread`'s body. */
function unreadBodyOf(
  body: Readonly<Record<string, unknown>>,
): Inbox.UnreadBody {
  if (!isInt(body.at)) return contract("unread takes {at}");
  return { at: body.at };
}

/** `POST /subjects/read`'s body, its subjects as slot keys. */
function subjectsReadOf(body: Readonly<Record<string, unknown>>): {
  readonly keys: readonly string[];
  readonly asOf: number | undefined;
  readonly viewingUntil: number | undefined;
} {
  const { asOf, viewingUntil } = body;
  if (
    (asOf !== undefined && !isInt(asOf)) ||
    (viewingUntil !== undefined && !isInt(viewingUntil))
  )
    return contract("asOf and viewingUntil are times");
  const list = body.subjects;
  if (!Array.isArray(list) || list.length > MAX_SUBJECTS)
    return contract(
      "subjects must be a list of at most " + String(MAX_SUBJECTS),
    );
  const keys = list.map((s: unknown) => {
    if (
      !isObject(s) ||
      !isInt(s.repoId) ||
      !isSubjectType(s.type) ||
      !isInt(s.number)
    )
      return contract("each subject is {repoId, type, number}");
    return String(s.repoId) + "|" + s.type + "|" + String(s.number);
  });
  return { keys, asOf, viewingUntil };
}

/**
 * Read by key: the threads and their slots (`seen` moves to `now`). With `asOf`, only those on which
 * nothing has happened since then, settled or still settling: their reader hasn't seen it.
 */
function readKeys(
  context: Ctx.Context,
  subjects: readonly string[],
  now: number,
  asOf?: number,
): void {
  context.storage.transactionSync(() => {
    const keys =
      asOf === undefined
        ? subjects
        : subjects.filter(
            (key) => (SlotsSql.select(context.sql, key)?.at ?? 0) <= asOf,
          );
    SlotsOps.readSubjects(context, keys, now);
    ThreadsSql.readKeys(context.sql, keys, now);
  });
}

export type {
  AnsweredMessage,
  ClosedMessage,
  Reachable,
  ReadMessage,
  UnreadMessage,
  StartMessage,
};
export {
  sentAs,
  answered,
  answeredOf,
  judged,
  judgedOf,
  answeredAt,
  answeredPolicy,
  tellAsker,
  closeAsked,
  closedPolicy,
  tellClosed,
  askStart,
  startPolicy,
  MAX_TEXT,
  noOne,
  deliver,
  deliverIn,
  message,
  messageOf,
  newMessageId,
  requireMessageable,
  readBodyOf,
  readKeys,
  readPolicy,
  readRest,
  readUpTo,
  undoRead,
  unreadBodyOf,
  unreadPolicy,
  unreadRest,
  subjectsReadOf,
};
