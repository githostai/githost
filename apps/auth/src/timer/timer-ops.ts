// The timers an agent set itself (githost/githost#861). Claude Code holds them in memory alone, so they end with
// its process, as when the agent sleeps. githost keeps each, and one that comes due with no process to run it is
// said to the agent as its own message: its Inbox wakes it, and holds the message through a stop, a spent budget
// or a Claude limit as it does any other. While a process that holds it runs, Claude Code runs it, and githost
// says nothing.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as GoalOps from "../goal/goal-ops.ts";
import * as Machine from "../machine/machine.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import * as RepoStandsSql from "../repo-stands/repo-stands-sql.ts";
import * as SessionOps from "../session/session-ops.ts";
import type * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as Timer from "./timer.ts";
import * as TimerSql from "./timer-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** An id or a process's name. */
const isName = (v: unknown): v is string =>
  typeof v === "string" && /^[\w.-]{1,64}$/.test(v);

/** The most a cron expression, or a schedule in words, runs to. */
const MAX_SCHEDULE = 200;

function parseSaid(value: unknown): Timer.Said {
  const { id, words, was, cron, every, repeats, dueAt } = isRecord(value)
    ? value
    : {};
  const said = words ?? null;
  const before = was ?? null;
  if (
    !isName(id) ||
    (said !== null && typeof said !== "string") ||
    (before !== null && !isName(before)) ||
    typeof cron !== "string" ||
    cron.length > MAX_SCHEDULE ||
    typeof every !== "string" ||
    typeof repeats !== "boolean" ||
    typeof dueAt !== "number" ||
    !Number.isSafeInteger(dueAt) ||
    dueAt < 0
  )
    throw invalid(
      "timers: each {id, words?, was?, cron, every, repeats, dueAt}",
    );
  return {
    id,
    words: said,
    was: before,
    cron,
    every: every.slice(0, MAX_SCHEDULE),
    repeats,
    dueAt,
  };
}

/** PUT /timers's body. */
function parseSyncBody(body: unknown): Timer.SyncBody {
  const { process, timers, gone, live, noRule } = isRecord(body) ? body : {};
  if (!isName(process)) throw invalid("process: a short name");
  const window = live ?? null;
  if (window !== null && !Number.isSafeInteger(window))
    throw invalid("live: the window's generation, a whole number");
  const listed: unknown = timers;
  const ended: unknown = gone ?? [];
  // Twice as many as are kept, so that one too many is refused by name and not with all the rest.
  const most = 2 * Timer.MAX_TIMERS;
  if (!Array.isArray(listed) || listed.length > most)
    throw invalid("timers: at most " + String(most));
  if (!Array.isArray(ended) || ended.length > most || !ended.every(isName))
    throw invalid("gone: the ids of at most " + String(most));
  return {
    process,
    noRule: noRule === true,
    live: typeof window === "number" ? window : null,
    timers: listed.map(parseSaid),
    gone: ended,
  };
}

/** Look at them when the next is due. One waiting for no later covers it. */
function schedule(context: Account.Context, at: number): void {
  QueueSql.ensure(
    context.sql,
    { type: "timer/look" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: at },
  );
}

/** The next one due that nobody has said yet. */
function scheduleNext(
  context: Account.Context,
  timers: readonly Timer.Val[],
  now: number,
): void {
  const due = timers.flatMap((t) =>
    t.said || t.dueAt <= now ? [] : [t.dueAt],
  );
  if (due.length > 0) schedule(context, Math.min(...due));
}

/**
 * What the agent reads when githost says one: its own words last, whole. Claude Code tells an agent to ask before it
 * runs a one-time timer it saved in a file and finds overdue as it starts, which is how one that githost woke finds it.
 */
const wordsOf = (timer: Timer.Val): string =>
  "Your timer is due" +
  (timer.repeats
    ? " (" +
      timer.every +
      "). It goes on, and is said once for all the rounds that passed while you couldn't run."
    : ".") +
  " This message's time is when it was due. If that's just now, you're on time: go ahead as you planned when you set it, even if Claude Code calls this same timer missed and says to ask first. If it's well past, see whether it still makes sense, and tell whoever is counting on it." +
  " What you set it to say:\n\n" +
  timer.words;

/**
 * Say one to the agent, once for the round it's due: kept if it repeats, else gone. While the last round's words
 * may be unread, as through a night of turns Claude refused, they stand for this one too. In a transaction.
 */
function say(context: Account.Context, timer: Timer.Val): void {
  const self = context.entity.accountId;
  if (!timer.waits)
    GoalOps.enqueueMessage(context, {
      to: self,
      from: self,
      at: timer.dueAt,
      text: wordsOf(timer),
    });
  if (timer.repeats)
    TimerSql.put(context.sql, { ...timer, said: true, waits: true });
  else TimerSql.remove(context.sql, timer.id);
}

/**
 * The ones that are still the agent's own to hear. Set before somebody took it over, one goes: its words
 * were said under the person before, and the conversation it's from isn't theirs to read (githost#835).
 */
function standing(context: Account.Context): readonly Timer.Val[] {
  const all = TimerSql.selectAll(context.sql);
  if (all.length === 0) return all;
  const over = context.entity.retiredAt !== null;
  return all.filter((timer) => {
    if (!over && !SessionOps.beforeItsPerson(context, timer.setAt)) return true;
    TimerSql.remove(context.sql, timer.id);
    return false;
  });
}

/**
 * Whether what says so is where the agent is live now. A session a runner started has a token of its own, which
 * names it: its Claude Code isn't told its id, so nothing it says could.
 */
function isLive(
  context: Account.Context,
  live: Session.Val,
  session: string | null,
  { live: window }: Timer.SyncBody,
): boolean {
  return session !== null
    ? session === live.id
    : window !== null &&
        window ===
          MachineSql.selectLive(context.sql, context.entity.accountId, live.id);
}

/** How far apart a one-time timer's two times may be: Claude Code runs each a little off its minute. */
const SAME_TIME_MS = 2 * 60_000;

/**
 * Whether two are one timer under two ids, by what they say and when. A one-time timer's cron is in its
 * computer's own time, so its moment is compared.
 */
const alike = (a: Timer.Listed, b: Timer.Listed): boolean =>
  a.words === b.words &&
  a.repeats === b.repeats &&
  (a.repeats ? a.cron === b.cron : Math.abs(a.dueAt - b.dueAt) <= SAME_TIME_MS);

/**
 * PUT /timers: what the agent's Claude Code holds now, as its session starts, as a timer is set or deleted, and
 * as a turn ends. One it no longer lists was run or deleted where the same process listed it before, unless it
 * repeats, since Claude Code ends those by itself after a time and its person was told of no end. Listed by an
 * earlier process, it was lost with that: said now if it came due, and to be set again where it's still to come.
 */
function sync(
  access: Account.ContextAccess,
  body: Timer.SyncBody,
  now: number,
): Timer.Synced {
  const { session } = AccountOps.requireSelf(access);
  const { context } = access;
  const { sql } = context;
  const live = SessionSql.selectLive(sql, context.entity.accountId);
  if (live === undefined || !isLive(context, live, session, body))
    return { moved: true, restore: [], refused: [], wakes: false };
  // Words that a data rule may cover are never kept, whatever plugin sends them. An error, and not `moved`: the
  // agent is then told that its timer runs only while it's awake. Told of none, githost gives back what it keeps.
  if (
    live.place !== "githost" &&
    !body.noRule &&
    body.timers.some((t) => t.words !== null)
  )
    throw new HttpError({
      status: 409,
      type: "data-rule-unsaid",
      message:
        "githost keeps an agent's timers here only where Claude Code says no data rule applies",
    });
  const wakes = !Machine.onMachine(live.runner);
  // Somebody took the agent over in the middle of this conversation: what it holds was set under the person
  // before, and goes with it (githost#835).
  if (SessionOps.beganUnderAnother(context, live)) {
    context.storage.transactionSync(() => standing(context));
    return { moved: false, restore: [], refused: [], wakes };
  }
  const restore: Timer.Listed[] = [];
  const refused: string[] = [];
  context.storage.transactionSync(() => {
    const gone = new Set(body.gone);
    const kept = new Set<string>();
    const rows = standing(context);
    const listed = new Map<string, Timer.Listed>();
    for (const { was, words, ...t } of body.timers) {
      const its =
        words ?? rows.find((row) => row.id === t.id || row.id === was)?.words;
      if (its === undefined) refused.push(t.id);
      else listed.set(t.id, { ...t, words: its });
    }
    const ids = new Set(rows.map((t) => t.id));
    for (const row of rows) {
      let timer = row;
      let is = listed.get(timer.id);
      // The same timer under another id: set again for the agent, or still held by a window it came back to.
      if (
        is === undefined &&
        (row.process !== body.process || gone.has(row.id))
      ) {
        is = [...listed.values()].find((t) => !ids.has(t.id) && alike(t, row));
        if (is !== undefined) {
          TimerSql.remove(sql, row.id);
          timer = { ...row, id: is.id };
        }
      }
      listed.delete(timer.id);
      const same = timer.process === body.process;
      if (gone.has(timer.id) || (is === undefined && same && !timer.repeats)) {
        TimerSql.remove(sql, timer.id);
        continue;
      }
      // A round that came due with nothing running to say it.
      const missed = !timer.said && timer.dueAt <= now && !same;
      if (is === undefined) {
        if (missed) say(context, timer);
        if (missed && !timer.repeats) continue;
        kept.add(timer.id);
        // One due in a moment is said by githost: set again now, it could come due before it's set.
        if (timer.repeats || timer.dueAt > now + Timer.GRACE_MS)
          restore.push(timer);
        continue;
      }
      if (missed && is.dueAt > timer.dueAt) {
        say(context, timer);
        if (!timer.repeats) continue;
      }
      kept.add(timer.id);
      // A one-time timer that's due and not run yet can be listed for its next match, a year away.
      const dueAt =
        !timer.repeats && timer.dueAt <= now ? timer.dueAt : is.dueAt;
      const said = (timer.said || missed) && dueAt <= timer.dueAt;
      if (
        same &&
        timer.id === row.id &&
        dueAt === timer.dueAt &&
        said === timer.said &&
        timer.held
      )
        continue;
      TimerSql.put(sql, {
        ...timer,
        dueAt,
        said,
        process: body.process,
        held: true,
      });
    }
    for (const timer of listed.values()) {
      if (gone.has(timer.id)) continue;
      if (
        kept.size >= Timer.MAX_TIMERS ||
        timer.words.length > Timer.MAX_WORDS
      ) {
        refused.push(timer.id);
        continue;
      }
      kept.add(timer.id);
      TimerSql.put(sql, {
        ...timer,
        setAt: now,
        process: body.process,
        held: true,
        said: false,
        waits: false,
      });
    }
    scheduleNext(context, TimerSql.selectAll(sql), now);
  });
  return {
    moved: false,
    restore,
    refused,
    wakes,
  };
}

/**
 * Whether githost can say a timer to the agent now: not as it starts, in a window on a person's computer, or
 * asleep while the repository it works in is deleted, which it goes on from once that's restored.
 */
const mayHear = (context: Account.Context, live: Session.Val): boolean =>
  live.state !== "starting" &&
  !Machine.onMachine(live.runner) &&
  !(live.state === "asleep" && RepoStandsSql.holdsBack(context.sql, live.id));

/**
 * timer/look: say each that's due, but for one the running Claude Code holds, which runs it itself. An agent
 * that has only just woken has a moment to say what it holds. One with no session, or in a window on a person's
 * computer, can't be woken: what it missed is said as it next says what it holds (sync), so that a laptop that
 * was only closed, and runs its own timer as it opens, isn't told of it twice.
 */
function look(context: Account.Context, now: number): void {
  const { sql, entity } = context;
  context.storage.transactionSync(() => {
    const due = standing(context).filter((t) => !t.said && t.dueAt <= now);
    const live = SessionSql.selectLive(sql, entity.accountId);
    if (due.length > 0 && live !== undefined && mayHear(context, live))
      for (const timer of due) {
        if (live.state === "running") {
          if (timer.held) continue;
          if (now < live.since + Timer.GRACE_MS) {
            schedule(context, live.since + Timer.GRACE_MS);
            continue;
          }
        }
        say(context, timer);
      }
    scheduleNext(context, TimerSql.selectAll(sql), now);
  });
}

/**
 * `session` went to sleep, or ended, and its Claude Code with it: what came due as it ran and wasn't run is to be
 * said. One that was renewed ends beside the next, whose Claude Code may have said already what it holds. In the
 * transaction of the move.
 */
function lookAfter(
  context: Account.Context,
  session: string,
  now: number,
): void {
  const timers = TimerSql.selectAll(context.sql);
  if (timers.length === 0) return;
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  if (live !== undefined && live.id !== session) return;
  TimerSql.letGo(context.sql);
  if (timers.some((t) => !t.said && t.dueAt <= now)) schedule(context, now);
}

/** The most of a timer's words a page is given. */
const MAX_SHOWN = 500;

/**
 * The next one still to come, for GET /session/list, which asks who may read that; `live`, its session. Its words
 * are for who may read what the agent was told then (readsBrief): they're from its conversation. None that was set before somebody took the agent over (standing). A repeating one that waits to be read has no next
 * time until its Claude Code runs.
 */
function next(
  access: Account.ContextAccess,
  live: Session.Val | undefined,
  now: number,
): Timer.Next | null {
  const { context } = access;
  if (
    context.entity.retiredAt !== null ||
    (live !== undefined && SessionOps.beganUnderAnother(context, live))
  )
    return null;
  const all = TimerSql.selectAll(context.sql).filter(
    (t) => !SessionOps.beforeItsPerson(context, t.setAt),
  );
  const soonest = all.find((t) => !t.said && t.dueAt > now);
  if (soonest === undefined) return null;
  const { dueAt, words, repeats, every, setAt } = soonest;
  return {
    dueAt,
    words: SessionOps.readsBrief(access, context.entity.accountId, setAt)
      ? words.slice(0, MAX_SHOWN)
      : null,
    repeats,
    every,
    wakes: live !== undefined && !Machine.onMachine(live.runner),
    more: all.length - 1,
  };
}

/** Claude answered a turn of the agent's: it has read what githost said, so the next round is said anew. */
function answered(context: Account.Context): void {
  TimerSql.setRead(context.sql);
}

export { answered, look, lookAfter, next, parseSyncBody, sync };
