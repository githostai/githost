// Waking an agent whose session isn't listening (MECHANISMS.md §6,
// "How delivery costs nothing while idle"). The rule:
//
//   while a settled line ready for the agent (a reason github-shapes' READY_FOR_YOU names, or a
//   comment that asks it to look now) is unacked (ready, or in a delivery never acked) and no
//   channel is open, the agent is woken, whoever caused the line: one message on the wake queue. Its
//   own act alone is no news to it, unless it's its message to itself or the answer to its watch. If
//   nothing listens after a wake, it's said again with backoff (REWAKE_MS doubling, at most WAKE_TRIES
//   times), and sooner (WAKE_AFTER_MS) when something waits that the last one didn't name: a new
//   author or reason, or a line settled since (a second message from the same person, after a wake its
//   runner refused, wakes it again, however many tries the first had).
//
// Its tries spent and nothing listening since, auth is told once ("gave-up", githost#280), so whoever
// answers for the agent hears it.
//
// A line only others asked for (slots-ops.ts onlyOthers) is no cause until a budget is known to cover
// the agent, or an owner of its organization to have written it as a message (githost#902): auth is asked once (a "cover" message on the same queue), whether or not it listens, and
// lets the lines in (letIn) when one does. Until then they wait for a turn something else starts.
//
// Listening is an open channel (ctx.getWebSockets()), never a row: a listen and its close write
// nothing unless they change something (the first listen ever, the first after the session slept or
// after a wake was said). So the judgment is armed by what can change its answer, one coalesced
// message per Inbox: a line settling with no channel open, a line only others asked for, the last
// channel closing with something waiting, the session sleeping, a listen that owes a "took". A client
// that long-polls closes its channel between polls, so within LISTEN_GAP_MS of a close (held in
// memory, never a row) the judgment waits for the next poll, except once the session is known asleep
// (auth's /asleep).
//
// Waiting or not, once nothing has listened for GONE_AFTER_MS auth is told once ("gone"): a session on
// a person's own machine has no runner to say it ended, so this is how githost knows the machine went
// away. The listen after it owes a "took" too. A session its runner put to sleep tells nothing here.
// The last close arms that judgment when none is armed, and a judgment that finds the agent still
// listening (by the last close, in memory) arms it again GONE_STEPS_MS later: a long-poll that goes on
// costs a few judgments an hour, never one a poll, and an Inbox evicted since counts as gone.
//
// It's judged on what waits, not on what just fired, and only an Inbox ever listened to says
// anything: a person's, or an agent's that never opened a channel, has no session to wake. Whether
// a session is asleep, and has a budget left to wake on, is the consumer's to judge (in auth).
// The first listen after a wake was said owes a "took" on the same queue, so the consumer can clear
// the session's "unheard" mark; wake/judge sends it.
//
// Interleaving (judge): the one await is the send. The wake is marked said before it, and unmarked
// if it fails (only this mark: a listen or a newer wake since leaves theirs).
import {
  NOT_RUNNING,
  NOT_RUNNING_SPENT,
  NOT_RUNNING_START,
} from "@githost/lib/causes";
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { isStrs } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import { openSockets } from "../../sockets.ts";
import * as Inbound from "@githost/lib/inbound";
import {
  actorOf,
  isIdList,
  parseText,
  stored,
  subjectOf,
  wroteOf,
} from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";
import * as AsksSql from "../asks/asks-sql.ts";
import * as Handed from "../slots/handed.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as WakeSql from "./wake-sql.ts";

/** wake/judge: judge (and send) a wake, or send an owed "took". Must not be lost; 1 subrequest. */
interface JudgeMessage {
  readonly type: "wake/judge";
}

const JUDGE: JudgeMessage = { type: "wake/judge" };

const judgePolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "waiting",
  why:
    "An agent with work waiting and nothing listening is woken only by this. Scheduled: at the next " +
    "moment the answer can change. A failed send is unmarked and retried by its successor, never thrown.",
  cost: 1,
  rows: { read: 120, written: 17 },
};

/** A wake with new causes comes at least this long after the last. */
const WAKE_AFTER_MS = 60_000;
/**
 * How long after a channel's close (or a take) the agent may still be between polls: what waits is
 * judged once it has passed. A long-poll's next poll opens within a second or two, a take without a
 * wait may come less often. A session known asleep (auth's /asleep) doesn't wait for it.
 */
const LISTEN_GAP_MS = 60_000;
/**
 * A wake the queue lost is asked again this long after githost-dead said so, doubling with each, at
 * most LOST_TRIES times until the agent listens (githost#668): over about a day and a half, so a queue
 * that's down for hours still delivers in the end, and an agent that can't start isn't asked forever.
 * One auth took and couldn't start isn't lost, and isn't asked again.
 */
const LOST_AFTER_MS = 60 * 60_000;
const LOST_TRIES = 5;

/** When a lost wake is asked again; Infinity when none waits, or its tries are spent. */
function lostAgainAt(row: WakeSql.WakeRow): number {
  if (row.lostAt === null || row.lostTries >= LOST_TRIES) return Infinity;
  return row.lostAt + LOST_AFTER_MS * 2 ** row.lostTries;
}

/**
 * githost-dead said a wake for this agent was lost (githost#668): asked again on the slow backoff,
 * if anything still waits then. In a transaction.
 */
function lost(context: Ctx.Context, at: number): void {
  if (!WakeSql.setLost(context.sql, at)) return;
  const row = WakeSql.select(context.sql);
  if (row === undefined) return;
  const again = lostAgainAt(row);
  if (again !== Infinity) armJudge(context, again);
}

/** Nothing listening for this long: the agent's session is gone, or its machine is. */
const GONE_AFTER_MS = 5 * 60_000;
/**
 * While the agent goes on listening, when "gone" is judged again: each step after the last, the last
 * kept. A machine that dies is shown asleep at most GONE_AFTER_MS plus the longest step after its last
 * listen (own-transcripts' cap: a person shouldn't be shown a wrong "running" for long).
 */
const GONE_STEPS_MS: readonly number[] = [5 * 60_000, 10 * 60_000, 15 * 60_000];
/** The longest of them: a judgment armed within it will judge gone in time. */
const GONE_LAST_STEP_MS = Math.max(...GONE_STEPS_MS);
/**
 * A line handed to a listening session and not acknowledged for this long: the session listens but
 * doesn't take it in (githost#337). Long: the plugin acknowledges once the text entered the session,
 * which waits for the running turn's next step, and one step (a build, a test run) can take most of an
 * hour. Assumed, not measured: no one step takes two. A turn's end would be the exact moment to judge.
 */
const UNHEARD_AFTER_MS = 2 * 60 * 60_000;
/** The first re-wake waits this long; each next one twice the last. */
const REWAKE_MS = 60_000;
/** The most wakes said for the same causes before a listen. */
const WAKE_TRIES = 6;
/**
 * After the last of them, how long the agent has to listen before auth is told that nothing took what
 * waits (githost#280): long enough to boot and begin. Said once for each time the tries are spent.
 */
const GAVE_UP_AFTER_MS = 5 * 60_000;
/** Beside what a wake said: auth was told of giving up on it. Another wake takes it away. */
const GAVE_UP = "gave-up";
/** The most authors a wake names. */
const WAKE_AUTHORS = 100;
/** The most waiting lines one judgment reads for their causes. */
const CAUSE_ROWS = 200;
/** A failed send tries again after this long. */
const SEND_RETRY_MS = 60_000;

/**
 * Judge at `at`, or sooner if a judgment already waits (a settle, the last close, the session asleep,
 * a listen owing a took): it's made from what's stored then, and queues the next. In a transaction.
 */
function armJudge(context: Ctx.Kept, at: number, failing?: true): void {
  QueueSql.ensure(context.sql, JUDGE, {
    priority: Queue.PRIORITY_FOREGROUND,
    scheduled: at,
    failing,
  });
}

/** Who caused a waiting line: its actor, and everyone whose change is in it. Empty: no one. */
function causesOf(r: SlotsSql.WaitingRow): readonly number[] {
  const actor = stored(r.actor, actorOf);
  const by = parseText(r.by);
  return [
    ...(actor === undefined ? [] : [actor.accountId]),
    ...(isIdList(by) ? by : []),
  ];
}

/**
 * Whether a line is news to the agent: anything but its own act alone. Its message to itself is for
 * its next session, and it asked to hear its watch's answer, whoever did the thing.
 */
const isNews = (
  reason: string,
  causes: readonly number[],
  agentId: number,
): boolean =>
  reason === "message" ||
  reason === "watch_done" ||
  causes.length === 0 ||
  causes.some((id) => id !== agentId);

/**
 * What `by` wrote on a waiting line's issue or pull request that the agent hasn't heard: the latest
 * that mentions someone, else the latest. Undefined when the line holds none of theirs (an
 * assignment, a message, a bare approval).
 */
function writtenBy(
  r: SlotsSql.WaitingRow,
  by: number,
): Inbound.WakeFrom | undefined {
  const number = subjectOf(parseText(r.subject))?.number;
  if (r.repoId === null || number === undefined) return undefined;
  const seen = SlotsSql.heldOf(r.seen);
  const wrote = Object.entries(SlotsSql.heldOf(r.now))
    .flatMap(([k, [value]]) => {
      const w = seen[k]?.[0] === value ? undefined : wroteOf(k, value);
      return w?.by === by ? [w] : [];
    })
    .toSorted((a, b) => b.at - a.at);
  const last = wrote.find((w) => w.passages.length > 0) ?? wrote[0];
  return last === undefined
    ? undefined
    : { by, repoId: r.repoId, number, what: last.what, id: last.id };
}

/**
 * What a waiting line names of `by`'s: what they wrote on its issue or pull request (writtenBy), else
 * the line itself when it's their assigning the agent one, asking it for a review, or messaging it.
 * Undefined for anything else (a bare approval, a run's end), which the wake counts but can't name.
 */
function causeOf(
  r: SlotsSql.WaitingRow,
  by: number,
): Inbound.WakeFrom | undefined {
  const wrote = writtenBy(r, by);
  if (wrote !== undefined) return wrote;
  const subject = subjectOf(parseText(r.subject));
  if (subject === undefined) return undefined;
  if (r.reason === "message")
    return subject.type === "Message" && subject.id !== undefined
      ? { by, what: "message", id: subject.id }
      : undefined;
  if (r.repoId === null || subject.number === undefined) return undefined;
  const on = { by, repoId: r.repoId, number: subject.number };
  if (r.reason === "assign") return { ...on, what: "assignment" };
  if (r.reason === "review_requested") return { ...on, what: "review_request" };
  return undefined;
}

/**
 * What each other account did last on a waiting line, and when: what they wrote there that the agent hasn't
 * heard, their message, or their closing it with no words. A label, an assignment or a new title says nothing.
 */
function wroteOn(
  r: SlotsSql.WaitingRow,
  self: number,
): readonly Inbound.WakeWrote[] {
  const subject = subjectOf(parseText(r.subject));
  const number = subject?.number;
  const on =
    r.repoId === null || number === undefined
      ? null
      : { repoId: r.repoId, number };
  if (on === null && r.reason !== "message") return [];
  const seen = SlotsSql.heldOf(r.seen);
  const now = SlotsSql.heldOf(r.now);
  const last = new Map<number, number>();
  const says = (by: number, at: number): void => {
    if (by !== self && at > (last.get(by) ?? 0)) last.set(by, at);
  };
  for (const [k, [value]] of Object.entries(now)) {
    const w = seen[k]?.[0] === value ? undefined : wroteOf(k, value);
    if (w !== undefined) says(w.by, w.at);
  }
  // The line names only its newest event's actor, so someone's closing it counts until another acts there.
  const to = now.state?.[0];
  const closed = (to === "closed" || to === "merged") && seen.state?.[0] !== to;
  const actor = stored(r.actor, actorOf);
  if (actor !== undefined && (r.reason === "message" || closed))
    says(actor.accountId, r.newestAt);
  // Closing what the agent had asked is no word to it, whether on the issue or with Close without answering.
  const wordless =
    r.reason === "closed_without_answer" || subject?.closed === true;
  return [...last].map(([by, at]) => ({
    by,
    at,
    on,
    ...Inbound.answersIn(subject),
    ...(wordless && by === actor?.accountId && at === r.newestAt
      ? { closed: true as const }
      : {}),
  }));
}

const askedIn = (v: unknown): Inbound.WakeAsked | undefined =>
  Inbound.isWakeAsked(v) ? v : undefined;

/** The lines that may wake the agent: asleep with its goal open, a merge of its pull request too (githost#1039). */
const waitingRows = (
  context: Ctx.Kept,
  limit: number,
): readonly SlotsSql.WaitingRow[] =>
  SlotsSql.waiting(
    context.sql,
    limit,
    null,
    WakeSql.sleepsOnGoal(WakeSql.select(context.sql)),
  );

/** What waits unacked, but for what was only sent: who caused it (≤ WAKE_AUTHORS), and its reasons. */
function waiting(context: Ctx.Context): {
  readonly authors: number[];
  /**
   * What set the wake off: what the waiting line whose event is newest names of its first cause but
   * the agent itself (causeOf). That cause leads `authors`, so the session names who did it.
   */
  readonly from: Inbound.WakeFrom | undefined;
  /** What the other lines others caused name, newest first (≤ WAKE_ALSO). */
  readonly also: Inbound.WakeFrom[];
  /** How many lines others caused, of the CAUSE_ROWS read. */
  readonly count: number;
  /** The newest of it that its owner or someone in its chain addressed to it. */
  readonly asked: Inbound.WakeAsked | undefined;
  /** What each of them wrote last, in each conversation, newest first (≤ WAKE_WROTE). */
  readonly wrote: readonly Inbound.WakeWrote[];
  readonly reasons: string[];
  /** When the newest waiting line's event happened. */
  readonly newest: number;
} {
  const rows = waitingRows(context, CAUSE_ROWS);
  const authors = new Set<number>();
  const reasons = new Set<string>();
  const self = context.entity.accountId;
  // The lines someone other than the agent caused, newest first: the first set the wake off, not the
  // oldest of what was still unheard when it did.
  const caused: { readonly row: SlotsSql.WaitingRow; readonly by: number }[] =
    [];
  const wrote: Inbound.WakeWrote[] = [];
  let asked: Inbound.WakeAsked | undefined;
  let newest = 0;
  for (const r of rows) {
    const causes = causesOf(r);
    if (!isNews(r.reason, causes, self)) continue;
    for (const id of causes) authors.add(id);
    const by = causes.find((id) => id !== self);
    if (by !== undefined) caused.push({ row: r, by });
    wrote.push(...wroteOn(r, self));
    const a = stored(r.asked, askedIn);
    if (a !== undefined && (asked === undefined || a.at > asked.at)) asked = a;
    reasons.add(r.reason);
    newest = Math.max(newest, r.newestAt);
  }
  caused.sort((a, b) => b.row.newestAt - a.row.newestAt);
  const latest = caused[0];
  const from =
    latest === undefined ? undefined : causeOf(latest.row, latest.by);
  const also: Inbound.WakeFrom[] = [];
  for (const c of caused.slice(1)) {
    if (also.length === Inbound.WAKE_ALSO) break;
    const named = causeOf(c.row, c.by);
    if (named !== undefined) also.push(named);
  }
  const led =
    latest === undefined
      ? [...authors]
      : [latest.by, ...[...authors].filter((a) => a !== latest.by)];
  return {
    authors: led.slice(0, WAKE_AUTHORS),
    from,
    also,
    count: caused.length,
    asked,
    wrote: wrote.toSorted((a, b) => b.at - a.at).slice(0, Inbound.WAKE_WROTE),
    reasons: [...reasons].toSorted(),
    newest,
  };
}

/** What a wake names of what woke it, as its message carries it. */
type Named = Pick<Inbound.WakeMessage, "from" | "also" | "count" | "wrote">;

/** What a wake names of what woke it: `also` and `count` only when there are others. */
const namedOf = (w: ReturnType<typeof waiting>): Named => ({
  ...(w.from === undefined ? {} : { from: w.from }),
  ...(w.also.length === 0 ? {} : { also: w.also }),
  ...(w.count > 1 ? { count: w.count } : {}),
  ...(w.wrote.length === 0 ? {} : { wrote: w.wrote }),
});

const NEWEST = "n:";

/** A said key's time: its digits, or 0 for one that isn't a time. */
const timeOf = (k: string): number => {
  const t = Number(k.slice(NEWEST.length));
  return Number.isFinite(t) ? t : 0;
};

/** The newest event time a wake has named, from what it said; 0 if none. */
const newestSaid = (said: readonly string[]): number =>
  said.reduce((n, k) => (k.startsWith(NEWEST) ? Math.max(n, timeOf(k)) : n), 0);

const keysOf = (w: {
  readonly authors: readonly number[];
  readonly reasons: readonly string[];
  readonly newest: number;
}): string[] => [
  ...w.authors.map((a) => "a:" + String(a)),
  ...w.reasons.map((r) => "r:" + r),
  NEWEST + String(w.newest),
];

const saidOf = (text: string | null): string[] => {
  const v = text === null ? [] : parseText(text);
  return isStrs(v) ? [...v] : [];
};

/**
 * When what waits is judged, from `at`: once a next poll has had time to open after a close
 * (LISTEN_GAP_MS), or at once when the session is known asleep or gone, or no close is remembered.
 */
function judgedAt(
  context: Ctx.Context,
  row: WakeSql.WakeRow,
  at: number,
): number {
  const closed = context.channelClosedAt;
  return WakeSql.notHeardSince(row) || closed === undefined
    ? at
    : Math.max(at, closed + LISTEN_GAP_MS);
}

type Judgment =
  | {
      readonly kind: "took";
      readonly message: Extract<Inbox.WakeMessage, { readonly kind: "took" }>;
    }
  | { readonly kind: "gone"; readonly message: Inbox.WakeMessage }
  | {
      readonly kind: "unheard";
      readonly message: Inbox.WakeMessage;
      /** The lines handed by then are the ones said unheard. */
      readonly before: number;
    }
  | { readonly kind: "cover"; readonly message: Inbox.WakeMessage }
  | {
      readonly kind: "gave-up";
      readonly message: Inbox.WakeMessage;
      readonly before: WakeSql.WakeRow;
      readonly next: number | undefined;
    }
  | {
      readonly kind: "wake";
      readonly message: Inbox.WakeMessage;
      readonly before: WakeSql.WakeRow;
      readonly next: number | undefined;
    }
  | { readonly kind: "none"; readonly next: number | undefined };

/** The rule, DO-local: a took owed, then whether it's gone, then a wake. What's sent is marked here. */
function check(context: Ctx.Context, listening: boolean, at: number): Judgment {
  const sql = context.sql;
  const row = WakeSql.select(sql);
  const agentId = context.entity.accountId;
  if (row !== undefined && row.tookPending !== 0) {
    WakeSql.clearTook(sql);
    const window = WakeSql.tookByWindow(row);
    return {
      kind: "took",
      message: { kind: "took", agentId, at, ...(window ? { window } : {}) },
    };
  }
  // Never listened to: no session to wake, and none to miss.
  if (row === undefined || row.tookAt === null)
    return { kind: "none", next: undefined };
  // Not listening, and nobody has said it slept or is gone: whether it's gone, by the last close.
  let goneNext: number | undefined;
  if (!listening && row.goneAt === null) {
    const closed = context.channelClosedAt;
    if (closed === undefined || at >= closed + GONE_AFTER_MS) {
      WakeSql.setGone(sql, at);
      context.goneChecks = 0;
      return { kind: "gone", message: { kind: "gone", agentId, at } };
    }
    const n = context.goneChecks ?? 0;
    context.goneChecks = n + 1;
    goneNext = at + (GONE_STEPS_MS[Math.min(n, GONE_STEPS_MS.length - 1)] ?? 0);
  }
  // Listening, and handed something that may wake it long ago and never acknowledged: auth hears a wake,
  // which marks a running session unheard, and says so to whoever answers for it (githost#337). The
  // acknowledgment, not the next listen, owes the "took" that clears it (slots-ops.ts ack).
  if (listening) {
    const oldest = Handed.oldestUntold(context);
    if (oldest !== undefined && at >= oldest + UNHEARD_AFTER_MS) {
      const w = waiting(context);
      if (w.reasons.length > 0)
        return {
          kind: "unheard",
          before: at - UNHEARD_AFTER_MS,
          message: {
            kind: "wake",
            agentId,
            authors: w.authors,
            ...namedOf(w),
            ...(w.asked === undefined ? {} : { asked: w.asked }),
            reasons: w.reasons,
            newest: w.newest,
            at,
          },
        };
    }
    if (oldest !== undefined && at < oldest + UNHEARD_AFTER_MS)
      goneNext = oldest + UNHEARD_AFTER_MS;
  }
  const j = checkWake(context, row, listening, at);
  // A cover sent is judged again at once, which judges gone again too.
  return goneNext === undefined || j.kind === "cover"
    ? j
    : { ...j, next: Math.min(j.next ?? goneNext, goneNext) };
}

/**
 * Each writer's newest of `messages`, newest first (≤ WAKE_WROTE), so nobody writing often hides another. By its line's
 * time, which is how letIn finds the ones auth names.
 */
function newestOfEach(
  messages: readonly SlotsSql.WaitingRow[],
): readonly Inbound.WakeWrote[] {
  const newest = new Map<number, number>();
  for (const r of messages) {
    const by = stored(r.actor, actorOf)?.accountId;
    if (by !== undefined && r.newestAt > (newest.get(by) ?? 0))
      newest.set(by, r.newestAt);
  }
  return [...newest]
    .map(([by, at]) => ({ by, at, on: null }))
    .toSorted((x, y) => y.at - x.at)
    .slice(0, Inbound.WAKE_WROTE);
}

/** Whether what waits wakes it, or asks auth for a budget. A wake to send is marked said here. */
function checkWake(
  context: Ctx.Context,
  row: WakeSql.WakeRow,
  listening: boolean,
  at: number,
): Exclude<Judgment, { kind: "took" | "gone" | "unheard" }> {
  const sql = context.sql;
  const agentId = context.entity.accountId;
  const outside = AsksSql.anyToAsk(sql) ? SlotsSql.askOutside(sql, null) : [];
  if (outside.length > 0) {
    const wrote = newestOfEach(SlotsSql.messagesOf(sql, outside));
    return {
      kind: "cover",
      message: {
        kind: "cover",
        agentId,
        ...(wrote.length === 0 ? {} : { wrote }),
        at,
      },
    };
  }
  // A channel is open: the session is there to hear it, and the channel's close judges again.
  if (listening) return { kind: "none", next: undefined };
  const w = waiting(context);
  if (w.reasons.length === 0) return { kind: "none", next: undefined };
  // Between polls: whatever armed this (a budget answered for, a took sent), the next may be opening.
  const until = judgedAt(context, row, at);
  if (until > at) return { kind: "none", next: until };
  const said = saidOf(row.said);
  // Past its own tries, a lost wake asked again (not one for something new): counted as that.
  let lost = false;
  if (row.sentAt !== null) {
    const known = new Set(said);
    // A later event is new; a line acked since (the newest going back) isn't.
    const fresh =
      keysOf(w).some((k) => !k.startsWith(NEWEST) && !known.has(k)) ||
      w.newest > newestSaid(said);
    const again =
      row.tries < WAKE_TRIES
        ? row.sentAt + REWAKE_MS * 2 ** Math.max(row.tries - 1, 0)
        : lostAgainAt(row);
    const soonest = fresh ? row.sentAt + WAKE_AFTER_MS : Infinity;
    const due = Math.min(again, soonest);
    // Its tries are spent, and none was lost by the queue: whoever answers for it is owed a word.
    if (due === Infinity && !known.has(GAVE_UP)) {
      const told = row.sentAt + GAVE_UP_AFTER_MS;
      if (at < told) return { kind: "none", next: told };
      WakeSql.setSaid(sql, [...said, GAVE_UP]);
      return {
        kind: "gave-up",
        message: { kind: "gave-up", agentId, at },
        before: row,
        next: undefined,
      };
    }
    if (due === Infinity) return { kind: "none", next: undefined };
    if (at < due) return { kind: "none", next: due };
    lost = row.tries >= WAKE_TRIES && due < soonest;
  }
  const tries = row.tries + 1;
  const again =
    tries < WAKE_TRIES ? at + REWAKE_MS * 2 ** (tries - 1) : undefined;
  // Only the newest line's time is kept: one key, however many lines have come.
  const kept = said.filter((k) => k !== GAVE_UP && !k.startsWith(NEWEST));
  const newest = Math.max(w.newest, newestSaid(said));
  WakeSql.sayWake(
    sql,
    at,
    tries,
    [...new Set([...kept, ...keysOf({ ...w, newest })])],
    lost,
  );
  return {
    kind: "wake",
    message: {
      kind: "wake",
      agentId,
      authors: w.authors,
      ...namedOf(w),
      ...(w.asked === undefined ? {} : { asked: w.asked }),
      reasons: w.reasons,
      newest: w.newest,
      ...(again === undefined ? {} : { again }),
      at,
    },
    before: row,
    next: again ?? at + GAVE_UP_AFTER_MS,
  };
}

async function judge(access: Queue.ReceiveAccess<Ctx.Context>): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const at = context.ports.now();
  // Only an open channel listens: one closing is still listed until its close is handled (and
  // after), and counting it put the wake off a minute.
  const listening = openSockets(context.state).length > 0;
  const j = storage.transactionSync(() => check(context, listening, at));
  let next: number | undefined;
  let failing: true | undefined;
  switch (j.kind) {
    case "none":
      next = j.next;
      break;
    case "unheard":
      try {
        await context.ports.wake.send(j.message);
        Handed.tell(context, j.before);
        // Judged again at once, so a wake's or gone's own next time is armed too (check arms the
        // next unheard time beside them).
        next = at;
      } catch (error) {
        console.warn(failureLine("inbox wake: the unheard send failed", error));
        next = at + SEND_RETRY_MS;
        failing = true;
      }
      break;
    case "took":
      try {
        await context.ports.wake.send(j.message);
        // The wake rule is judged next, at once (a send a message).
        next = at;
      } catch (error) {
        console.warn(failureLine("inbox wake: the took send failed", error));
        WakeSql.oweTook(sql, j.message.window === true);
        next = at + SEND_RETRY_MS;
        failing = true;
      }
      break;
    case "gone":
      try {
        await context.ports.wake.send(j.message);
        // What waits is judged next, at once (a send a message).
        next = at;
      } catch (error) {
        console.warn(failureLine("inbox wake: the gone send failed", error));
        WakeSql.unsayGone(sql, at);
        next = at + SEND_RETRY_MS;
        failing = true;
      }
      break;
    case "cover":
      try {
        await context.ports.wake.send(j.message);
        next = at;
      } catch (error) {
        console.warn(failureLine("inbox wake: the cover send failed", error));
        AsksSql.unask(sql);
        next = at + SEND_RETRY_MS;
        failing = true;
      }
      break;
    case "gave-up":
      try {
        await context.ports.wake.send(j.message);
        next = j.next;
      } catch (error) {
        console.warn(failureLine("inbox wake: the gave-up send failed", error));
        // Only that mark: another wake said since stands.
        const { before } = j;
        storage.transactionSync(() =>
          WakeSql.unsayWake(sql, before.sentAt ?? at, before),
        );
        next = at + SEND_RETRY_MS;
        failing = true;
      }
      break;
    case "wake":
      try {
        await context.ports.wake.send(j.message);
        next = j.next;
      } catch (error) {
        console.warn(failureLine("inbox wake: the wake send failed", error));
        storage.transactionSync(() => WakeSql.unsayWake(sql, at, j.before));
        next = at + SEND_RETRY_MS;
        failing = true;
      }
      break;
  }
  if (next !== undefined) armJudge(context, next, failing);
}

/**
 * The agent listens (a channel opened, or a take): writes only what changes (WakeSql.listenChanges),
 * and a "took" owed is judged now. `window`: it names the agent's live window, as the plugin does once its
 * session has begun; anything else listening doesn't say that session runs. In a transaction.
 */
function listen(context: Ctx.Context, at: number, window: boolean): void {
  const row = WakeSql.select(context.sql);
  if (!WakeSql.listenChanges(row, window)) return;
  // Listening anew: gone is judged from its first step again.
  context.goneChecks = 0;
  if (WakeSql.listened(context.sql, at, row, window)) armJudge(context, at);
}

/** Whether a line that may wake the agent waits unacked: one is enough. */
function anyWaiting(context: Ctx.Kept): boolean {
  return waitingRows(context, 1).length > 0;
}

/**
 * The last channel closed: if something that may wake the agent waits, it's judged once a next poll
 * has had time to open. Whether it's gone is judged GONE_AFTER_MS on, unless a judgment is armed
 * already, which judges that too: a long-poll's closes, one a poll, write nothing. In a transaction.
 */
function stopListening(context: Ctx.Kept, at: number): void {
  context.channelClosedAt = at;
  const row = WakeSql.select(context.sql);
  if (row === undefined || row.tookAt === null) return;
  if (anyWaiting(context)) armJudge(context, at + LISTEN_GAP_MS);
  // One armed already judges gone too, and re-arms its steps: a long-poll's closes, one a poll, write
  // nothing. Only one that runs within the steps counts: a delivery's unheard look, hours on, doesn't,
  // or a machine gone would show running for hours.
  else if (
    row.goneAt === null &&
    !QueueSql.waits(context.sql, JUDGE, at + GONE_AFTER_MS + GONE_LAST_STEP_MS)
  )
    armJudge(context, at + GONE_AFTER_MS);
}

/**
 * A settle turn fired or folded lines (slots settle): with a channel open, it's offered there and
 * the channel's close judges. With none, judged now, or, when one closed within LISTEN_GAP_MS (a
 * long-poll between polls), once the next poll has had time to open. A session known asleep is
 * judged now. In a transaction.
 */
function settled(context: Ctx.Context, at: number, listening: boolean): void {
  const { sql } = context;
  const row = WakeSql.select(sql);
  if (row === undefined || row.tookAt === null) return;
  // Asked whether or not it listens: an idle session hears them too once a budget covers it.
  if (AsksSql.anyToAsk(sql)) {
    armJudge(context, at);
    return;
  }
  if (listening || !anyWaiting(context)) return;
  armJudge(context, judgedAt(context, row, at));
}

/**
 * What only others asked for wakes it too, judged now: all of it, as a budget covers the agent, or only the messages
 * `said` names, which an owner of its organization wrote (githost#902). In a transaction.
 */
function letIn(
  context: Ctx.Context,
  said: readonly Inbound.WakeAsked[] | undefined,
  at: number,
): void {
  if (said === undefined) AsksSql.letIn(context.sql);
  else AsksSql.letInOnly(context.sql, SlotsSql.heldMessages(context.sql, said));
  armJudge(context, at);
}

/**
 * The session slept: what it was handed is offered again, and what waits is judged now. `again`: the
 * agent was stopped and is started again, so the wakes that couldn't reach it meanwhile aren't counted.
 * `goalOpen`: it has a goal it hasn't said is done.
 * In a transaction.
 */
function asleep(
  context: Ctx.Context,
  at: number,
  { again, goalOpen }: { readonly again: boolean; readonly goalOpen: boolean },
): void {
  Handed.clear(context);
  WakeSql.slept(context.sql, again, goalOpen);
  armJudge(context, at);
}

/**
 * The window a take or channel names, by the live generation its session began with (githost#315):
 * `live` when it's the newest the Inbox has heard of, `newer` when it's newer than that (kept now: 1 W;
 * the caller closes the older windows' channels), `moved` when a later window has been heard of since.
 * Call it in a transaction.
 */
function windowOf(
  context: Ctx.Context,
  gen: number,
): "live" | "newer" | "moved" {
  const known = WakeSql.selectLiveWindow(context.sql);
  if (gen < known) return "moved";
  if (gen === known) return "live";
  WakeSql.setLiveWindow(context.sql, gen);
  return "newer";
}

/**
 * Whether a credential's session has ended (githost#279): it takes, listens to and acknowledges
 * nothing here, as a window the agent has moved from doesn't. Null (not a session's) never has. Each
 * session is looked up once while the object stays in memory: a row read for its first take.
 */
function hasEnded(context: Ctx.Kept, session: string | null): boolean {
  if (session === null) return false;
  context.ended ??= new Map();
  let ended = context.ended.get(session);
  if (ended === undefined) {
    ended = WakeSql.selectEnded(context.sql, session) !== undefined;
    context.ended.set(session, ended);
  }
  return ended;
}

/**
 * Why a credential's session may not take, listen or acknowledge here, as far as this object knows:
 * `ended` (githost#279); `asleep`, with its runner, when it's the one githost last called asleep, which
 * the caller asks that runner's queue about before refusing (githost#229: only a wake hands an asleep
 * session work, and the queue marks it running before its runner resumes it); undefined when it may.
 * Null (not a session's) always may.
 */
function refused(
  context: Ctx.Kept,
  session: string | null,
):
  | { readonly kind: "ended" }
  | { readonly kind: "asleep"; readonly runner: string; readonly at: number }
  | undefined {
  if (session === null) return undefined;
  if (hasEnded(context, session)) return { kind: "ended" };
  if (context.asleepSession === undefined)
    context.asleepSession = WakeSql.selectAsleep(context.sql) ?? null;
  const asleep = context.asleepSession;
  return asleep !== null && asleep.session === session
    ? { kind: "asleep", runner: asleep.runner, at: asleep.at }
    : undefined;
}

/**
 * Why a message to the agent won't be taken up now, as auth last told it (githost#200): a key of the
 * causes table, or what holds it on a person; nothing while it will be (1 R). Only
 * that person hears which of their machines it's on. What they send it themselves lets it go on in a
 * codespace they stopped (codespace-ops.ts asked), so that waits for nothing. Nor does what the person it answers to
 * (`answersTo`) sends it on a Claude limit: it tries Claude once for that (auth's personAskedSince, githost#1049).
 * Once its session is over, somebody whose words don't start it (`starts` false) hears that, and not of its budget: funded,
 * it still wouldn't read what they wrote (githost#1144). Unless something listens here all the same, as an agent does that
 * works outside githost on its own token (1 R more).
 */
function waits(
  context: Ctx.Kept,
  senderId: number,
  answersTo: boolean,
  starts: boolean,
): Pick<Inbox.MessageAnswer, "waits" | "waitsOn"> {
  const row = WakeSql.selectWaits(context.sql);
  if (row === undefined || row.cause === null) return {};
  if (starts && row.cause === NOT_RUNNING_SPENT) return { waits: "budget" };
  if (
    row.cause === NOT_RUNNING ||
    row.cause === NOT_RUNNING_SPENT ||
    row.cause === NOT_RUNNING_START
  ) {
    if (WakeSql.select(context.sql)?.goneAt === null) return {};
    if (!starts) return { waits: NOT_RUNNING };
    return row.cause === NOT_RUNNING_START ? { waits: row.cause } : {};
  }
  const theirs = row.personId === senderId;
  if (row.cause === "codespace-stopped" && theirs) return {};
  if (row.cause === "limit" && answersTo) return {};
  return {
    waits: row.cause,
    ...(row.machine === null || !theirs ? {} : { waitsOn: row.machine }),
  };
}

/** `session` went asleep at `at` on `runner`: its credential is refused until it runs again. In a transaction. */
function sleeps(
  context: Ctx.Kept,
  session: string,
  runner: string,
  at: number,
): void {
  WakeSql.setAsleep(context.sql, session, runner, at);
  context.asleepSession = { session, runner, at };
}

/**
 * `session` isn't asleep: its runner's queue says it runs again, or it ended. Given `at`, only the
 * mark made then goes: a newer `/asleep` that landed while the queue was asked stays. In a transaction.
 */
function awake(context: Ctx.Kept, session: string, at?: number): void {
  WakeSql.clearAsleep(context.sql, session, at);
  // The cache is dropped rather than judged, so the next refusal reads the row as it stands.
  context.asleepSession = undefined;
}

/** The session ended at `at`: kept, so what its credential says from now on is refused. In a transaction. */
function ended(context: Ctx.Kept, session: string, at: number): void {
  awake(context, session);
  // What's past a day goes, a few as each end comes: past any credential a stopping session holds.
  WakeSql.pruneEnded(context.sql, at - SESSIONS_KEEP_MS);
  WakeSql.insertEnded(context.sql, session, at);
  context.ended ??= new Map();
  context.ended.set(session, true);
}

/**
 * `session` goes on, as of `at`: one ended by a start that was to go on from it, and failed, is heard and handed
 * messages here again (githost#1018). In a transaction.
 */
function goesOn(context: Ctx.Kept, session: string, at: number): void {
  WakeSql.clearEnded(context.sql, session, at);
  // Dropped rather than judged, so the next refusal reads the row as it stands.
  context.ended?.delete(session);
}

/** How long an ended session is kept (githost#279). */
const SESSIONS_KEEP_MS = 86_400_000;

export type { JudgeMessage };
/**
 * A take or an offer handed a line for the first time: whether it's taken in is judged UNHEARD_AFTER_MS
 * on (one coalesced message: only an earlier one waiting makes it sooner). In a transaction.
 */
function handed(context: Ctx.Context, at: number): void {
  // Only an Inbox listened to has a session to judge (a person's has none).
  if ((WakeSql.select(context.sql)?.tookAt ?? null) === null) return;
  armJudge(context, at + UNHEARD_AFTER_MS);
}

/**
 * An acknowledgment heard a line the agent had been said not to hear: auth hears a "took", which
 * clears its unheard mark. In a transaction.
 */
function heardAgain(context: Ctx.Context, at: number): void {
  WakeSql.oweTook(context.sql, false);
  armJudge(context, at);
}

export {
  LOST_AFTER_MS,
  lost,
  ended,
  goesOn,
  hasEnded,
  refused,
  sleeps,
  awake,
  windowOf,
  GONE_AFTER_MS,
  LISTEN_GAP_MS,
  UNHEARD_AFTER_MS,
  WAKE_AFTER_MS,
  asleep,
  waits,
  handed,
  heardAgain,
  judge,
  judgePolicy,
  letIn,
  listen,
  settled,
  stopListening,
};
