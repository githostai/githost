// What somebody has to put right about the agent (githost#821): a start that failed, an end nobody asked
// for, a wake refused, a disk filling, a move off its computer, a message or an assignment that couldn't
// start it, a session that takes none of its messages. Each account told has one line about the
// agent, that says the latest, and it's settled once it's over: the agent is at work again, was started
// again, was retired, or answers to somebody else.
//
// What's owed is kept (SessionState.owed) in the same step as what it's about, and the queue holds only whom
// to tell: `tell` reads what's kept as it runs, so a send tried again can't bring old news, and a restart
// loses none.
import { failureLine } from "@githost/lib/failure-line";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Queue from "@githost/lib/queue";
import { isAgentId } from "@githost/directory/read";
import type * as Account from "../account/account.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as StopSql from "../stop/stop-sql.ts";
import * as Session from "./session.ts";
import * as SessionOps from "./session-ops.ts";
import * as TellingOps from "./telling-ops.ts";
import * as SessionSql from "./session-sql.ts";

/** What's owed as its caller says it. */
type News = Pick<
  Session.Owed,
  "to" | "as" | "kind" | "title" | "url" | "session" | "fold" | "waits"
>;

/** The one line each person has about the agent. */
const lineOf = (accountId: number): Session.Fold => ({
  incident: "agent:" + String(accountId),
});

function owedOf(context: Account.Context): readonly Session.Owed[] {
  return Session.owedOf(
    SessionSql.selectState(context.sql, context.entity.accountId)?.owed ?? null,
  );
}

/** `owed` in place of what `to` is owed; undefined: nothing. */
function put(
  context: Account.Context,
  to: number,
  owed: Session.Owed | undefined,
): void {
  const others = owedOf(context).filter((o) => o.to !== to);
  SessionSql.setOwed(
    context.sql,
    context.entity.accountId,
    owed === undefined ? others : [...others, owed],
  );
}

function queueTell(context: Account.Context, to: number): void {
  QueueSql.ensure(
    context.sql,
    { type: "session/owed", to },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
  );
}

/**
 * Somebody is to be told. Call it in the step that wrote what it's about, with nothing awaited between. The
 * same thing said again of the same session is already told, and rings nobody twice.
 */
function owe(context: Account.Context, news: News, at: number): void {
  const { sql, entity } = context;
  const kept = Session.owedOf(
    SessionSql.ensureState(sql, entity.accountId).owed,
  );
  const before = kept.find((o) => o.to === news.to);
  if (
    before !== undefined &&
    // Each message or assignment that couldn't start it is answered, though the reason is the same.
    news.kind !== "not-started" &&
    before.kind === news.kind &&
    before.title === news.title &&
    before.session === news.session &&
    over(context, before, open(context)) === undefined
  )
    return;
  SessionSql.setOwed(sql, entity.accountId, [
    ...kept.filter((o) => o !== before),
    {
      ...news,
      at,
      sent: false,
      line: before?.line ?? false,
      shared: before?.shared ?? null,
    },
  ]);
  queueTell(context, news.to);
}

const open = (context: Account.Context): Session.Val | undefined =>
  SessionSql.selectOpen(context.sql, context.entity.accountId);

/** Who has it to put right now, the agent having perhaps changed hands since. */
function whose(context: Account.Context, owed: Session.Owed): number {
  const { entity, sql } = context;
  if (owed.as === "above" || entity.type !== "Bot") return owed.to;
  return owed.as === "person"
    ? SessionOps.personOf(context, entity)
    : (AgentsSql.selectTree(sql, entity.accountId)?.creatorId ?? owed.to);
}

/** What became of it, once there's nothing left to put right, as its line says it; undefined while there is. */
function over(
  context: Account.Context,
  owed: Session.Owed,
  live: Session.Val | undefined,
): string | undefined {
  const { entity } = context;
  if (entity.type !== "Bot") return undefined;
  const { login } = entity;
  // What nothing confirmed has stopped may run on, whatever became of its agent.
  if (owed.kind !== "unconfirmed") {
    if (entity.retiredAt !== null) return login + " was retired";
    if (entity.revokedAt !== null) return login + " was revoked";
  }
  if (whose(context, owed) !== owed.to)
    return login + " answers to somebody else now";
  const another = live !== undefined && live.id !== owed.session;
  switch (owed.kind) {
    case "ended":
      // A start that failed may leave the session it was to renew: that one's back once it runs.
      if (live === undefined) return undefined;
      if (live.startedAt >= owed.at)
        return another ? login + " was started again" : undefined;
      return live.state === "running" && live.since >= owed.at
        ? login +
            " is back at work in its session: its renewal didn't start, so that one goes on"
        : undefined;
    case "unconfirmed":
      return another && live.startedAt >= owed.at
        ? login + " was started again"
        : undefined;
    case "wake-refused":
    case "lost":
      if (live === undefined) return login + " was stopped";
      if (another) return login + " was started again";
      // Running alone doesn't say so: a wake its runner refuses runs first too (SessionOps.isBack).
      if (live.wakeRefused !== null) return undefined;
      // Its computer is back, and it was between turns there, or is about to be woken (SessionOps.runnerBack).
      return owed.kind === "lost" && live.state === "asleep"
        ? login + "'s computer is back online"
        : login + " is back at work";
    case "disk":
      if (live === undefined)
        return login + "'s session ended, and its disk with it";
      if (owed.room === true) return login + " has room on its disk again";
      return another ? login + " was started again" : undefined;
    case "unheard":
      if (live === undefined) return login + " was stopped";
      if (another) return login + " was started again";
      // Marked again since, that's told by itself once it has lasted (SessionOps.tellUnheard).
      if (live.unheardAt === owed.at) return undefined;
      return live.state === "asleep"
        ? login + " is asleep now"
        : login + " takes its messages again";
    case "removed-moved":
      return another ? login + " was started again" : undefined;
    case "not-started": {
      if (live !== undefined) return login + " was started";
      // Stopped since, it starts on nothing by itself. One refused because it's stopped is still to be put right.
      const stop = StopSql.selectMark(context.sql, entity.accountId);
      return stop !== undefined && stop.at >= owed.at
        ? login + " was stopped"
        : undefined;
    }
  }
}

/** The agent's run changed: whoever's line is over is to be told. In the caller's transaction. */
function look(
  context: Account.Context,
  kept: string | null,
  live: Session.Val | undefined,
): void {
  for (const owed of Session.owedOf(kept))
    if (over(context, owed, live) !== undefined) queueTell(context, owed.to);
}

/** The same, where the caller has read neither. */
function lookNow(context: Account.Context): void {
  const kept =
    SessionSql.selectState(context.sql, context.entity.accountId)?.owed ?? null;
  if (kept !== null) look(context, kept, open(context));
}

/** Its disk has room again, by itself or with help: whoever was told it's filling is to be told so. */
function madeRoom(context: Account.Context): void {
  const kept = owedOf(context);
  if (!kept.some((o) => o.kind === "disk")) return;
  SessionSql.setOwed(
    context.sql,
    context.entity.accountId,
    kept.map((o) => (o.kind === "disk" ? { ...o, room: true } : o)),
  );
  lookNow(context);
}

/**
 * The agent changed hands, in the caller's transaction: what those before were owed is over for them, and is
 * the next ones' while it still stands.
 */
function makerMoved(context: Account.Context): void {
  for (const owed of owedOf(context)) {
    const to = whose(context, owed);
    if (to === owed.to) continue;
    queueTell(context, owed.to);
    const theirs = { ...owed, to };
    if (over(context, theirs, open(context)) === undefined)
      owe(context, theirs, Date.now());
  }
}

/** Whether `to` is owed word of `kind`, and it isn't over. */
const stands = (
  context: Account.Context,
  to: number,
  kind: Session.Owed["kind"],
): boolean =>
  owedOf(context).some(
    (o) =>
      o.to === to &&
      o.kind === kind &&
      over(context, o, open(context)) === undefined,
  );

/**
 * What `to` wrote or assigned that was to start the agent and couldn't, as they were told, while that still stands: said
 * to them alone.
 */
function unstartedFor(
  context: Account.Context,
  to: number,
): Session.Unstarted | undefined {
  const owed = owedOf(context).find(
    (o) =>
      o.to === to &&
      o.kind === "not-started" &&
      over(context, o, open(context)) === undefined,
  );
  if (owed === undefined) return undefined;
  const { at, title: said, waits } = owed;
  return { at, said, ...(waits === undefined ? {} : { waits }) };
}

/** Whether `to` has, or is about to have, a line of the agent's own, that its being back at work settles. */
const hasLine = (context: Account.Context, to: number): boolean =>
  !isAgentId(to) &&
  owedOf(context).some((o) => o.to === to && (o.line || o.fold === undefined));

/**
 * The session/owed message: tell `to` how things stand now (at most 3). What's over settles their line, whether
 * or not the send that made it was heard to arrive, and takes the agent off one it shares with others, which
 * the last of them settles; else what's owed is said, once. In an agent's Inbox what's over is taken back where it's
 * still unheard, there or with whoever stands in for that agent since. Never throws: a send that may pass later queues its own
 * successor with backoff, and one refused for good is let go.
 */
async function tell(
  context: Account.Context,
  to: number,
  attempt: number,
): Promise<void> {
  const { entity: agent } = context;
  if (agent.type !== "Bot") return;
  const owed = owedOf(context).find((o) => o.to === to);
  if (owed === undefined) return;
  const became = over(context, owed, open(context));
  if (became === undefined && owed.sent) return;
  const access = { context, rid: crypto.randomUUID() };
  const line = lineOf(agent.accountId);
  const settle = (title: string, what: Session.Fold = line): Promise<void> =>
    TellingOps.deliverAbout(
      access,
      agent,
      to,
      title,
      // With the line: an Inbox takes each event once, and what's owed may settle two.
      "over:" + what.incident,
      Date.now(),
      what,
      owed.at,
      { settled: true },
    );
  // An agent has it as news of this one, which goes on to whoever stands in once it's retired: held as of when it went
  // wrong, so it takes back this and nothing said since (githost#1173).
  const takeBack = (title: string): Promise<void> =>
    TellingOps.deliverAbout(
      access,
      agent,
      to,
      { title, url: owed.url },
      "over",
      owed.at,
      undefined,
      owed.at,
      { settled: true },
    );
  // As it's kept now: a newer one owed meanwhile stands, and has a message of its own.
  const keep = (next: Session.Owed | undefined): void => {
    const now = owedOf(context).find((o) => o.to === to);
    if (now?.at !== owed.at || now.kind !== owed.kind) return;
    // Room may have come back while it was being said.
    put(context, to, next === undefined ? next : { ...next, room: now.room });
  };
  try {
    if (became !== undefined) {
      if (owed.line) await settle(became);
      if (owed.shared !== null) await settle(became, { incident: owed.shared });
      // Unsent, it may still have arrived.
      if (isAgentId(to)) await takeBack(became);
      keep(undefined);
      return;
    }
    const own = !isAgentId(to) && owed.fold === undefined;
    const shared = isAgentId(to) ? null : (owed.fold?.incident ?? null);
    // Something newer went wrong before the agent was taken off the line it shared.
    if (owed.shared !== null && owed.shared !== shared)
      await settle(owed.title, { incident: owed.shared });
    // Before the send: one that fails may have arrived.
    if (owed.line !== own || owed.shared !== shared)
      keep({ ...owed, line: owed.line || own, shared });
    await TellingOps.deliverAbout(
      access,
      agent,
      to,
      { title: owed.title, url: owed.url },
      owed.kind === "unconfirmed" ? "ended" : owed.kind,
      owed.at,
      own ? line : owed.fold,
    );
    // One line with other agents' says it: the agent's own, if it had one, has nothing left to ask.
    if (!own && owed.line) await settle(owed.title);
    keep({ ...owed, sent: true, line: own, shared });
  } catch (error) {
    const refused = SessionOps.isFinalRefusal(error);
    console.error(
      failureLine("session/owed: " + (refused ? "refused" : "failed"), error),
    );
    if (refused) {
      keep(became === undefined ? { ...owed, sent: true } : undefined);
      return;
    }
    QueueSql.enqueue(
      context.sql,
      { type: "session/owed", to, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  }
}

export type { News };
export {
  hasLine,
  look,
  lookNow,
  madeRoom,
  makerMoved,
  owe,
  stands,
  tell,
  unstartedFor,
};
