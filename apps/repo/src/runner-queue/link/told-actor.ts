// The link aspect's message: `link/told`, whether a computer is connected, told to its owner's Account.
//
// Only this object knows whether the computer's socket is open, and the list of an owner's runners and
// the pick of one for a start (auth's runner aspect) are the Account's, which can't ask every runner's
// queue. So it's told when that changes, on githost-session-moved as `runner/link`:
//
// - online, when the computer connects and the Account doesn't have it so already;
// - offline, when githostd says it's shutting down, when its socket is found silent (it's been gone for
//   minutes by then), or once a socket that dropped has been gone past the grace (link-actor.ts). A laptop that drops and comes back all day tells nothing: until the grace is over
//   the list says online, while this object, which a start asks, knows better. A drop past the grace
//   is told offline as of when it left even if it's back by the time this runs, and online after:
//   its sessions were moved and their people told it went offline, so its Account has to hear it
//   went, or it never hears it's back (githost#229's "back online" line).
//
// The message says how things stand when it's sent, TELL_MS after a close, so a githostd that
// restarts tells nothing either (an open is told at once, but only when the Account has it offline). One that starts and shuts down within that time tells offline again.
//
// - await ports.sendLink: one queue send.
//
// Must not be lost: an owner's list would go on showing a computer that's gone as online. A send that
// fails is tried again with backoff.
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerSql from "../runner-queue-sql.ts";
import * as LinkActor from "./link-actor.ts";
import * as LinkOps from "./link-ops.ts";

interface ToldMessage {
  readonly type: "link/told";
  /** It was found silent, so it's already been gone for minutes: no grace before its owner hears. */
  readonly silent?: true;
  /** It was gone past the grace, having left at this time: told offline as of then, back or not. */
  readonly lost?: number;
}

const MESSAGE: ToldMessage = { type: "link/told" };
const SILENT: ToldMessage = { type: "link/told", silent: true };
/**
 * How long after a socket closes the Account is told, so a githostd that restarts tells nothing. A
 * socket that opens, when the Account doesn't have it online, is told at once: someone who just
 * started githost-runner is looking at their list (githost#229).
 */
const TELL_MS = 2_000;
const RETRY_MS = 30_000;
/** The most agents its person's line names; the rest are counted. */
const NAMED = 3;

/** In the caller's transaction: its owner may have to hear how the runner's connection stands. */
function queueTold(context: Ctx.Context, now: number, silent = false): void {
  QueueSql.ensure<ToldMessage>(context.sql, silent ? SILENT : MESSAGE, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now + TELL_MS,
  });
}

/** In the caller's transaction: it connected, and its owner hasn't been told it's online. */
function queueToldOnline(context: Ctx.Context, now: number): void {
  QueueSql.ensure<ToldMessage>(context.sql, MESSAGE, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/** In the caller's transaction: it was gone past the grace, having left at `leftAt`. */
function queueToldLost(
  context: Ctx.Context,
  now: number,
  leftAt: number,
): void {
  QueueSql.ensure<ToldMessage>(
    context.sql,
    { type: "link/told", lost: leftAt },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now + TELL_MS },
  );
}

async function receiveToldMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: ToldMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  const since = LinkOps.onlineSince(context, now);
  const told = RunnerSql.selectLinkTold(context.sql);
  // Gone past the grace and not told so: offline as of then, whatever it is now.
  const lost = message.lost !== undefined && told !== false;
  const at = lost ? message.lost : (since ?? context.entity.leftAt);
  if (at === null) return;
  const online = !lost && since !== undefined;
  // A shutdown is told though offline was the last thing told: a computer gone again before its owner
  // heard it was back had called as it started, and the Account has it online for that call until it
  // hears of this later leaving.
  if (
    !lost &&
    told === online &&
    (online || context.entity.leftHow !== "shutdown")
  )
    return;
  // Dropped, and within the grace: `link/lost` tells it if it stays away.
  if (
    !lost &&
    !online &&
    message.silent !== true &&
    context.entity.leftHow === "failed" &&
    now - at < LinkActor.GRACE_MS
  )
    return;
  // The agents its going stopped, for its person's line (githost#229): told offline as lost, the
  // leaving's own; told back after offline was told, the newest leaving that stopped any.
  const stopped = lost
    ? RunnerSql.selectLostAt(context.sql, message.lost, NAMED)
    : online && told === false
      ? RunnerSql.selectLostAt(context.sql, undefined, NAMED)
      : undefined;
  try {
    await context.ports.sendLink({
      kind: "runner/link",
      ownerId: context.entity.ownerId,
      runner: context.entity.runnerId,
      online,
      at,
      ...(stopped === undefined ? {} : { stopped }),
    });
  } catch (error) {
    console.error(
      failureLine(
        "runner " +
          context.entity.runnerId +
          ": telling its owner it's " +
          (online ? "online" : "offline"),
        error,
      ),
    );
    QueueSql.ensure<ToldMessage>(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + RETRY_MS,
      failing: true,
    });
    return;
  }
  context.storage.transactionSync(() => {
    RunnerSql.setLinkTold(context.sql, online);
    // Back after its owner was told it went: the agents its going stopped hear too (link-actor.ts).
    if (online && told === false) LinkActor.queueBack(context, at);
  });
  // It may have connected or gone while that was sent, when this still said what was told before.
  if (LinkOps.online(context) !== online) queueTold(context, Date.now());
}

const toldPolicies: Queue.Policies<ToldMessage> = {
  "link/told": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "An owner's list would go on showing a computer that's gone as online, and starts be picked for it.",
    cost: 1,
    rows: { read: 30, written: 9 },
  },
};

export type { ToldMessage as Message };
export {
  TELL_MS,
  toldPolicies as policies,
  queueTold,
  queueToldOnline,
  queueToldLost,
  receiveToldMessage as receive,
};
