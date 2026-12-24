// The link aspect's message: `link/lost`, a self-hosted runner gone past its grace (docs/contributing/runners.md,
// "Liveness without heartbeats").
//
// A person's computer holds a socket to its queue (`GET /socket`). When the last one closes, or goes
// silent past the watch (link-ops.ts), the runner row says when and how it left (1 W), and this message
// waits GRACE_MS: a laptop changing networks reconnects well within it, and nothing more is written.
// One that says it's shutting down gives back the wakes it was handed at once (putDown).
// If it hasn't come back by then, it's lost: what it had been handed and hadn't answered goes back in
// line for when it returns (or for the start's own deadline, untaken-actor.ts, if it never does), and
// its running sessions are asleep, as a report leaving them out would say. Its makers hear once, from
// the sessions' moves, in one incident.
//
// Must not be lost: nothing else notices a computer that dropped without a word. The receiver makes no
// subrequest; its moves go to the outbox. Each agent it stopped is kept (link_lost), so that once the
// computer is back each one's maker hears that too.
//
// And `link/back`: a lost computer is connected again and its owner told so (told-actor.ts). Each agent
// its going stopped is told, up to 100 in one sendBatch to githost-session-moved, the rest in the next
// message; the agent's Account turns its maker's line to "<computer> is back online". Telling each agent,
// not the computer's owners, reaches whoever got the line: an organization's member whose agent ran on
// the organization's computer as well as its owners. Must not be lost: a line that's never told stays
// saying a computer is offline. A send that fails is tried again with backoff.
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as JobsOps from "../jobs/jobs-ops.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as RunnerSql from "../runner-queue-sql.ts";
import * as LinkOps from "./link-ops.ts";
import * as ToldActor from "./told-actor.ts";
import * as SessionsOps from "../sessions/sessions-ops.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";

interface LostMessage {
  readonly type: "link/lost";
  /** When it left: a later leaving queues its own, and this one finds the row moved on. */
  readonly leftAt: number;
}

interface BackMessage {
  readonly type: "link/back";
  /** When it connected again. */
  readonly at: number;
}

type LinkMessage = LostMessage | BackMessage;

/** Agents told it's back in one send: a sendBatch takes at most 100. */
const BACK_BATCH = 100;
const BACK_RETRY_MS = 30_000;

/** How long a runner may be gone before it's lost. */
const GRACE_MS = 5 * 60_000;

/**
 * How long a computer has been gone before an agent that was asleep on it as it went, and is woken, is said to
 * sleep for that. As long as auth waits before it moves an agent off a computer that's gone (LOST_WAIT_MS), since
 * an agent said so may be moved at its next wake.
 */
const SAY_GONE_MS = 15 * 60_000;

/**
 * Why a session its computer went away under is asleep: agent-life's cause, in `why` until moveSession
 * takes status and cause. It names the computer, because its makers' one line for the incident is the
 * computer's (auth's telling-ops.ts lostFold): a person with two computers has to know which went.
 */
const LOST_PREFIX = "machine-lost: ";
const LOST_SUFFIX = " went offline";
const lostWhy = (computer: string): string =>
  LOST_PREFIX + computer + LOST_SUFFIX;
/**
 * Why a session is asleep on a computer its person stopped (githostd closed with "shutdown") and didn't
 * start again within the grace. Not a lost computer's: its makers aren't told, and the session isn't moved
 * elsewhere (auth's LOST_WHY doesn't match it). It waits for that computer, as its person meant.
 */
const stoppedWhy = (computer: string): string =>
  computer + " was stopped by its person";
/** Whether `why` is a lost computer's, as lostWhy writes it. */
const isLostWhy = (why: string | null): boolean =>
  why !== null && why.startsWith(LOST_PREFIX) && why.endsWith(LOST_SUFFIX);

/** In the caller's transaction: the runner's last socket closed at `now`. */
function queueLost(context: Ctx.Context, now: number): void {
  QueueSql.enqueue<LostMessage>(
    context.sql,
    { type: "link/lost", leftAt: now },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now + GRACE_MS },
  );
}

/** In the caller's transaction: a lost computer is back, at `at`, and the agents it stopped are to hear. */
function queueBack(context: Ctx.Context, at: number): void {
  QueueSql.ensure<BackMessage>(
    context.sql,
    { type: "link/back", at },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

async function receiveLinkMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: LinkMessage,
): Promise<void> {
  if (message.type === "link/lost") {
    receiveLost(access.context, message);
    return;
  }
  await receiveBack(access.context, message);
}

async function receiveBack(
  context: Ctx.Context,
  message: BackMessage,
): Promise<void> {
  const rows = RunnerSql.selectLost(context.sql, BACK_BATCH);
  const last = rows.at(-1);
  if (last === undefined) return;
  const { runnerId, name } = context.entity;
  try {
    await context.ports.sendBacks(
      rows.map((r) => ({
        kind: "runner/back",
        agentId: r.agentId,
        runner: runnerId,
        ownerId: context.entity.ownerId,
        name,
        leftAt: r.leftAt,
        at: message.at,
      })),
    );
  } catch (error) {
    console.error(
      failureLine(
        "runner " + runnerId + ": telling its agents it's back",
        error,
      ),
    );
    QueueSql.ensure<BackMessage>(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + BACK_RETRY_MS,
      failing: true,
    });
    return;
  }
  context.storage.transactionSync(() => {
    RunnerSql.deleteLostThrough(context.sql, last);
    if (rows.length === BACK_BATCH) queueBack(context, message.at);
  });
}

/** How a session its computer left at `leftAt` is put to sleep: one incident for all that leaving stopped. */
function asleepBy(
  context: Ctx.Context,
  leftAt: number,
  how: RunnerQueue.LeftHow,
): SessionsOps.MoveOptions {
  const { name, runnerId } = context.entity;
  const incident = "runner-lost:" + runnerId + ":" + String(leftAt);
  return how === "shutdown"
    ? { why: stoppedWhy(name), cause: "machine-stopped", incident }
    : { why: lostWhy(name), cause: "machine-lost", incident };
}

/**
 * In the caller's transaction: the computer closed its socket at `now` saying it's shutting down, and
 * the wakes it held go back in line. As it stops, githost-runner says each agent it cut off, and githost
 * asks for that agent's wake while the socket is still open: handed down it, the wake would have the
 * agent said to be working on a computer that's off. The rest waits for the grace, since it may be
 * switching to a newer version, which is handed what this one left unanswered.
 */
function putDown(context: Ctx.Context, now: number): void {
  for (const id of JobsSql.releaseWakes(context.sql))
    SessionsOps.moveSession(
      context,
      id,
      "asleep",
      now,
      asleepBy(context, now, "shutdown"),
    );
}

/**
 * In the caller's transaction: something woke a session here. Asleep already as its computer went offline, nothing
 * told its agent's Account (receiveLost says it of the running ones alone): now that somebody waits for the agent,
 * it's told, once, so the agent's page says why it's quiet and it may start somewhere else (githost#926).
 */
function sayGone(context: Ctx.Context, id: string, now: number): void {
  const { kind, leftAt, leftHow } = context.entity;
  if (
    kind !== "local" ||
    leftAt === null ||
    leftHow === "shutdown" ||
    now - leftAt < SAY_GONE_MS ||
    LinkOps.online(context, now)
  )
    return;
  const agentId = SessionsSql.selectSession(context.sql, id)?.agentId;
  // Once for each time the computer leaves: its Account forgot the last as the computer came back (receiveBack),
  // though the session's own `why` here still says it.
  if (agentId === undefined || RunnerSql.isLost(context.sql, leftAt, agentId))
    return;
  const { why, cause, incident } = asleepBy(context, leftAt, "failed");
  if (why === undefined) return;
  const said = SessionsOps.saySleepsWhy(
    context,
    id,
    why,
    now,
    true,
    cause,
    incident,
  );
  // Once the computer is back its agent hears that too, and waits for it no more (receiveBack).
  if (said !== undefined) RunnerSql.insertLost(context.sql, leftAt, agentId);
}

function receiveLost(context: Ctx.Context, message: LostMessage): void {
  // Back since, or gone again later (that leaving has its own message).
  if (LinkOps.online(context) || context.entity.leftAt !== message.leftAt)
    return;
  const now = Date.now();
  const lost = context.entity.leftHow !== "shutdown";
  const asleep = asleepBy(
    context,
    message.leftAt,
    lost ? "failed" : "shutdown",
  );
  context.storage.transactionSync(() => {
    JobsOps.requeueHeld(context, now);
    for (const s of SessionsSql.selectLive(context.sql))
      if (s.state === "running") {
        SessionsOps.moveSession(context, s.id, "asleep", now, asleep);
        // Its maker hears it went offline (auth's lostFold), and so, once it's back, that it is.
        if (lost) RunnerSql.insertLost(context.sql, message.leftAt, s.agentId);
      }
    // A shutdown was told as it left.
    if (lost) ToldActor.queueToldLost(context, now, message.leftAt);
  });
}

const linkPolicies: Queue.Policies<LinkMessage> = {
  "link/lost": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A computer that dropped without a word leaves its sessions running and its jobs held: nothing else notices.",
    cost: 0,
    // A computer back, or gone again since, reads nothing. One lost puts each running session to sleep,
    // tells its Account and keeps its agent for when it's back (about 10 R and 6 W a session), so it's
    // priced at the most live sessions a runner keeps (MAX_LIVE_SESSIONS, 200), all running: 2006 read
    // and 1404 written (measured 2026-12-20), and a fifth more. A runner's capacity, 64 at most, keeps it
    // well under that.
    rows: { read: 2410, written: 1685 },
  },
  "link/back": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A person told a computer went offline, with their agent on it, is never told it's back: the line goes on saying it's offline.",
    cost: 1,
    // A page of 100 agents read, and deleted, by the primary key.
    rows: { read: 220, written: 220 },
  },
};

export type { LinkMessage as Message };
export {
  GRACE_MS,
  isLostWhy,
  lostWhy,
  stoppedWhy,
  linkPolicies as policies,
  putDown,
  sayGone,
  SAY_GONE_MS,
  queueBack,
  queueLost,
  receiveLinkMessage as receive,
};
