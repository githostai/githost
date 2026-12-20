// The link aspect's message: `link/lost`, a self-hosted runner gone past its grace (docs/contributing/runners.md,
// "Liveness without heartbeats").
//
// A person's computer holds a socket to its queue (`GET /socket`). When the last one closes, or goes
// silent past the watch (link-ops.ts), the runner row says when and how it left (1 W), and this message
// waits GRACE_MS: a laptop changing networks reconnects well within it, and nothing more is written.
// If it hasn't come back by then, it's lost: what it had been handed and hadn't answered goes back in
// line for when it returns (or for the start's own deadline, untaken-actor.ts, if it never does), and
// its running sessions are asleep, as a report leaving them out would say. Its makers hear once, from
// the sessions' moves, in one incident.
//
// Must not be lost: nothing else notices a computer that dropped without a word. The receiver makes no
// subrequest; its moves go to the outbox.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as JobsOps from "../jobs/jobs-ops.ts";
import * as LinkOps from "./link-ops.ts";
import * as ToldActor from "./told-actor.ts";
import * as SessionsOps from "../sessions/sessions-ops.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";

interface LostMessage {
  readonly type: "link/lost";
  /** When it left: a later leaving queues its own, and this one finds the row moved on. */
  readonly leftAt: number;
}

/** How long a runner may be gone before it's lost. */
const GRACE_MS = 5 * 60_000;

/**
 * Why a session its computer went away under is asleep: agent-life's cause, in `why` until moveSession
 * takes status and cause. It names the computer, because its makers' one line for the incident is the
 * computer's (auth's session-ops.ts lostFold): a person with two computers has to know which went.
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

function receiveLostMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: LostMessage,
): Promise<void> {
  const { context } = access;
  // Back since, or gone again later (that leaving has its own message).
  if (LinkOps.online(context) || context.entity.leftAt !== message.leftAt)
    return Promise.resolve();
  const now = Date.now();
  const incident =
    "runner-lost:" + context.entity.runnerId + ":" + String(message.leftAt);
  context.storage.transactionSync(() => {
    JobsOps.requeueHeld(context, now);
    for (const s of SessionsSql.selectLive(context.sql))
      if (s.state === "running")
        SessionsOps.moveSession(context, s.id, "asleep", now, {
          why:
            context.entity.leftHow === "shutdown"
              ? stoppedWhy(context.entity.name)
              : lostWhy(context.entity.name),
          incident,
        });
    // A shutdown was told as it left.
    if (context.entity.leftHow !== "shutdown")
      ToldActor.queueToldLost(context, now, message.leftAt);
  });
  return Promise.resolve();
}

const lostPolicies: Queue.Policies<LostMessage> = {
  "link/lost": {
    kind: "must-not-be-lost",
    why: "A computer that dropped without a word leaves its sessions running and its jobs held: nothing else notices.",
    cost: 0,
    // A computer back, or gone again since, reads nothing. One lost puts each running session to sleep
    // and tells its Account (about 10 R and 5 W a session), so it's priced at the most live sessions a
    // runner keeps (MAX_LIVE_SESSIONS, 200), all running: 2006 read and 1004 written (measured
    // 2026-12-20), and a fifth more. A runner's capacity, 64 at most, keeps it well under that.
    rows: { read: 2410, written: 1205 },
  },
};

export type { LostMessage as Message };
export {
  GRACE_MS,
  isLostWhy,
  lostWhy,
  stoppedWhy,
  lostPolicies as policies,
  queueLost,
  receiveLostMessage as receive,
};
