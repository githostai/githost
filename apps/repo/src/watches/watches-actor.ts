// The watches aspect's actor messages (queue.ts's conventions): watches/ring, a page of ringing
// armed by a ref update through the aspect's mark, and watches/sweep, the retention sweep of kept
// versions. Each step is bounded (watches-ops.ts) and queues its own next step.
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import type * as Watches from "./watches.ts";
import * as WatchesLiveOps from "./watches-live-ops.ts";
import * as WatchesOnceOps from "./watches-once-ops.ts";
import * as WatchesOps from "./watches-ops.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;
/** Retry a failed ring step after a minute: its pending row and the mark stay. */
const RING_RETRY_MS = 60_000;

interface WatchesRingMessage {
  readonly type: "watches/ring";
}

interface WatchesSweepMessage {
  readonly type: "watches/sweep";
}

/** A thing that watches wait on moved: tell them, if it's done (watches-once-ops.ts). */
interface WatchesDoneMessage {
  readonly type: "watches/done";
  readonly thing: Watches.Thing;
}

/**
 * A deployment went out to `environment`, or failed: whoever waits for a commit after `after` there is told, if it
 * has theirs (watches-live-ops.ts). One commit a step.
 */
interface WatchesLiveMessage {
  readonly type: "watches/live";
  readonly environment: string;
  readonly deploymentId: number;
  readonly failed: boolean;
  readonly after: string;
}

/**
 * Run `runId` finished, and not well: whoever waits for a commit it has, where it was to deploy, is told if it never got
 * that far (watches-live-ops.ts). `after`: the last wait judged. One commit or one environment a step.
 */
interface WatchesUnsentMessage {
  readonly type: "watches/unsent";
  readonly runId: number;
  readonly after: string;
}

/** Watches that waited their whole time. */
interface WatchesExpireMessage {
  readonly type: "watches/expire";
}

type WatchesMessage =
  | WatchesRingMessage
  | WatchesSweepMessage
  | WatchesDoneMessage
  | WatchesLiveMessage
  | WatchesUnsentMessage
  | WatchesExpireMessage;

/** Each step keeps its throw in: the mark stays set, so the step re-queues itself. */
async function receiveWatchesMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: WatchesMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  const self: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  const retry =
    message.type === "watches/ring" ||
    message.type === "watches/done" ||
    message.type === "watches/live" ||
    message.type === "watches/unsent"
      ? RING_RETRY_MS
      : SWEEP_RETRY_MS;
  try {
    switch (message.type) {
      case "watches/ring":
        await WatchesOps.ringStep(self, now);
        break;
      case "watches/sweep":
        WatchesOps.sweep(self, now);
        break;
      case "watches/done":
        WatchesOnceOps.doneStep(self, message.thing, now);
        break;
      case "watches/live":
        await WatchesLiveOps.liveStep(self, message, now);
        break;
      case "watches/unsent":
        await WatchesLiveOps.unsentStep(self, message, now);
        break;
      case "watches/expire":
        WatchesOnceOps.expireStep(self, now);
        break;
      default:
        return Queue.unknownMessage(message);
    }
  } catch (error) {
    if (error instanceof Queue.UnknownQueueMessage) throw error;
    console.error(failureLine(message.type + " failed; retrying", error));
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + retry,
      failing: true,
    });
  }
}

const watchesPolicies: Queue.Policies<WatchesMessage> = {
  "watches/ring": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "The ring mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would leave every later push's watchers unrung. Paged (≤ RING_PAGE outbox puts a step); one engine read only for an update whose paths its writer didn't know.",
    cost: 1,
    // Measured 2,857 R / 101 W for a push of CHANGED_MAX paths under REPO_GLOBS globs, the most it
    // matches (watches.test.ts): its paths' prefixes looked up, a page of RING_PAGE rung.
    rows: { read: 3_600, written: 130 },
  },
  "watches/sweep": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version past the window, counted against the payer.",
    cost: 0,
    // A page of SWEEP_PAGE versions: measured 506 R / 104 W beside 150 waiting and 1,000.
    rows: { read: 640, written: 130 },
  },
  "watches/done": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A thing is done once: a lost step would leave whoever waits on it asleep until their watch expires. Paged (≤ TELL_PAGE watches a step), local SQL.",
    cost: 0,
    // A page of TELL_PAGE told, each a delivery on the outbox and its watch removed as a version:
    // measured 954 R / 300 W beside 60 waiting and 300 (watches-once.test.ts).
    rows: { read: 1_200, written: 380 },
  },
  "watches/live": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A deployment goes out once: a lost step would leave whoever waits for their commit there asleep until the next one, or until their watch expires. One commit a step, so one engine call however many are waited for, and ≤ TELL_PAGE watches told.",
    cost: 1,
    // A page of TELL_PAGE told, as a done step tells, beside the deployment and the next commit waited for.
    rows: { read: 1_220, written: 380 },
  },
  "watches/unsent": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A run ends once, and one that never got as far as deploying leaves no deployment to say so: a lost step would leave whoever waits for their commit asleep until the next one goes out, or until their watch expires. One commit or one environment a step, so one engine call at most, and ≤ TELL_PAGE watches told.",
    cost: 1,
    // A page of TELL_PAGE told, as a live step tells, beside the run, the newest PUT_RIGHT_WINDOW runs of its workflow,
    // and the deployment and job it's compared with, read again before it tells.
    rows: { read: 1_440, written: 380 },
  },
  "watches/expire": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "The expiry's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would leave watches waiting for good, with nothing told.",
    cost: 0,
    // A page of TELL_PAGE told it didn't happen, as a done step tells: measured 1,054 R / 303 W beside 60
    // waiting and 300 (watches-once.test.ts).
    rows: { read: 1_320, written: 380 },
  },
};

export type { WatchesMessage as Message };
export { receiveWatchesMessage as receive, watchesPolicies as policies };
