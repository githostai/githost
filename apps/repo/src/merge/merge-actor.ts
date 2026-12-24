// The merge aspect's actor messages (queue.ts's conventions):
// - merge/compute: one pull's mergeability and code owners, from the engine at (head, base tip),
//   coalesced per pull by its mark. At most 3 subrequests: the engine, the directory's one batch,
//   and the Tenant's team lookup.
// - merge/base: a base branch moved; pages its open pulls into merge/compute, or, deleted, moves or closes
//   them (merge-base-gone.ts).
// - merge/head-gone: a branch was deleted, here or in a fork; closes the open pulls from it, a page a step
//   (merge-head-gone.ts).
// - merge/auto: a pull with auto-merge may be ready; merges it through MergePath as its enabler, or,
//   on a base with a merge queue, enters it in the queue as its enabler.
// - merge/sweep: auto-merge's kept versions past the restore window, a bounded page a step.
//
// The engine fails two ways (engine-port.ts): a refusal is an answer, recorded and shown; a
// transient failure throws, and is tried again later, for as long as it takes (again). A throw records
// nothing, so the pull's facts stay empty ("checking…") rather than guessed.
import { failureLine, wordsShown } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import { HttpError } from "@githost/lib/http-error";
import * as MergeArranged from "../merge-queue/merge-arranged.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { actingOf } from "../repo/acting.ts";
import { BRANCH_LOCKED, canStill } from "../repo/can.ts";
import { computeNow } from "./merge-compute.ts";
import * as MergeOps from "./merge-ops.ts";
import { REBASE_COMMITS } from "./merge-routes.ts";
import * as MergeSql from "./merge-sql.ts";
import * as MergeHeadGone from "./merge-head-gone.ts";
import { walkStep } from "./merge-walk.ts";
import * as MergePath from "./merge-path.ts";
import * as MergeReviewers from "./merge-reviewers.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;

/** The wait before a compute or an attempt that failed goes again, doubling up to the most. */
const AGAIN_MS = 5_000;
const AGAIN_MOST_MS = 3_600_000;

interface MergeComputeMessage {
  readonly type: "merge/compute";
  readonly number: number;
  /** Compute even when the stored check is for this head and base tip (MergeOps.requestCompute). */
  readonly fresh?: boolean;
  /** How often it has failed; absent for none. */
  readonly tries?: number;
}

interface MergeBaseMessage {
  readonly type: "merge/base";
  readonly baseRef: string;
  /** How often the engine has failed to compare a deleted base's (merge-base-gone.ts); absent for none. */
  readonly tries?: number;
}

interface MergeAutoMessage {
  readonly type: "merge/auto";
  readonly number: number;
  /** How often it has failed; absent for none. */
  readonly tries?: number;
}

interface MergeSweepMessage {
  readonly type: "merge/sweep";
}

type MergeMessage =
  | MergeComputeMessage
  | MergeBaseMessage
  | MergeHeadGone.Message
  | MergeAutoMessage
  | MergeSweepMessage;

/**
 * `message` once more, later. Nobody is there to try it for them: a pull request would say it's checking, or
 * that auto-merge is on, and wait for a push that may never come (githost#858). Scheduled rather than thrown,
 * so one pull request's failure doesn't hold the others' in this lane.
 */
function again(
  access: Repo.ContextAccess,
  message: MergeComputeMessage | MergeAutoMessage,
  error: unknown,
): void {
  const tries = (message.tries ?? 0) + 1;
  console.error(
    failureLine(
      `${message.type}: pull ${String(message.number)} failed ${String(tries)} times; again later`,
      error,
    ),
  );
  QueueSql.enqueue<MergeMessage>(
    access.context.sql,
    { ...message, tries },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled:
        Date.now() +
        Math.min(AGAIN_MOST_MS, AGAIN_MS * 2 ** Math.min(tries - 1, 12)),
      failing: true,
    },
  );
}

/** merge/compute. A throw (the engine unreachable) leaves the facts unknown, and it's tried again (again). */
async function receiveMergeCompute(
  access: Repo.ContextAccess,
  message: MergeComputeMessage,
): Promise<void> {
  if (message.fresh === true || !MergeOps.isComputed(access, message.number))
    await computeNow(access, message.number);
  // A queue landing that waited on this (code owners for the base's new tip) goes again.
  MergeQueueOps.computed(access, message.number, Date.now());
}

/**
 * The enabler as can() judges them now; a refusal turns auto-merge off (disabled, with why) and
 * answers null. An agent's, refused, is put down as its stop's when that's why (merge-arranged.ts, ≤ 2).
 */
async function enablerOf(
  access: Repo.ContextAccess,
  number: number,
  baseRef: string,
  now: number,
): Promise<Awaited<ReturnType<typeof canStill>> | null> {
  try {
    return await canStill(
      access,
      MergeSql.selectAutoMergeAct(access.context.sql, number),
      "pulls:merge",
      { ref: "refs/heads/" + baseRef },
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    await MergeArranged.settle(access, MergeQueuePath.domainPath, number);
    if (MergeSql.selectAutoMerge(access.context.sql, number) === null)
      return null;
    const lost = enablerLost(error);
    if (lost === null) {
      // Passing: it stays on, and the next cause (a push, a review, a check) tries again.
      console.info(
        failureLine(
          `merge/auto: pull ${String(number)} waits: its enabler is refused for now`,
          error,
        ),
      );
      return null;
    }
    // As GitHub does when whoever turned it on loses write: auto_merge_disabled, with why.
    MergeOps.disableAutoMerge(access, null, number, lost, now);
    return null;
  }
}

/**
 * Why the enabler's refusal turns auto-merge off, or null for one that passes: a locked branch
 * (an admin unlocks it), a rate refusal or any other 4xx that isn't about who they are. Off: their
 * access gone (403, 404), or their grant ended since they turned it on (401).
 */
function enablerLost(error: HttpError): string | null {
  if (error.status === 401) return "their grant ended: " + error.message;
  if (error.status === 404) return "the enabler may no longer merge here";
  if (error.status !== 403) return null;
  if (error.message.startsWith(BRANCH_LOCKED)) return null;
  return "the enabler may no longer merge: " + error.message;
}

/**
 * merge/auto: when the gate passes for anyone, merge through MergePath as the auto-merge's enabler,
 * judged as they stand now (canStill: their role, their grant, the base's protection), with no
 * bypass: auto-merge waits for the rule, as GitHub's does. A refusal the enabler can't wait out
 * (their path grants, their access gone) turns auto-merge off with why; a moved head or base, or a
 * gate that closed again, waits for the next cause. A transient failure throws, and is tried again (again).
 */
async function receiveMergeAuto(
  access: Repo.ContextAccess,
  message: MergeAutoMessage,
): Promise<void> {
  const now = Date.now();
  const pull = PullsSql.selectRow(access.context.sql, message.number);
  if (pull === undefined) return;
  // A base that merges through a queue: auto-merge enters it as its enabler (GitHub's behavior),
  // judged as can() answers them now, and the queue judges readiness (a head behind the base is
  // the queue's to build on). Not ready yet, or full: auto-merge stays on for the next cause.
  if (MergeQueueOps.hasQueue(access.context.sql, pull.baseRef)) {
    const queued = MergeOps.attemptQueued(access, message.number);
    if (queued === null) return;
    const enabler = await enablerOf(access, message.number, pull.baseRef, now);
    if (enabler === null) return;
    // The enabler queues only what their path grants cover, as PUT /pulls/:n/queue checks it.
    const paths = await MergePath.queuePathsRefusal(
      access,
      enabler.paths,
      message.number,
    );
    if (paths !== null) {
      if (paths.type === "paths")
        MergeOps.autoMergeRefused(
          access,
          message.number,
          { refused: "paths", reason: paths.message },
          Date.now(),
        );
      else
        console.info(
          `merge/auto: pull ${String(message.number)} waits: ${wordsShown(paths.message)}`,
        );
      return;
    }
    const reviewers = await MergeReviewers.reviewersToMerge(
      access,
      message.number,
    );
    // Turned off while the homes and the engine were asked: it enters nothing.
    if (MergeSql.selectAutoMerge(access.context.sql, message.number) === null)
      return;
    try {
      MergeQueueOps.enqueue(
        access,
        MergeQueuePath.domainPath,
        { acting: actingOf(access, enabler), bypass: false, reviewers },
        message.number,
        { expectedHead: pull.headOid },
        Date.now(),
      );
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      console.info(
        failureLine(
          `merge/auto: pull ${String(message.number)} can't enter the queue yet`,
          error,
        ),
      );
    }
    return;
  }
  const waiting = MergeSql.selectAutoMerge(access.context.sql, message.number);
  if (waiting === null) {
    MergeSql.clearAttempt(access.context.sql, message.number);
    return;
  }
  // The base's rule, or the repository, stopped taking its method since it was turned on. Nothing the pull
  // waits for changes that, so it goes off with the words turning it on would be refused with.
  const refused = MergeOps.methodRefused(
    access,
    pull.baseRef,
    waiting.method,
    () => false,
  );
  if (refused !== null) {
    MergeSql.clearAttempt(access.context.sql, message.number);
    MergeOps.autoMergeRefused(
      access,
      message.number,
      { refused: "method", reason: refused },
      now,
    );
    return;
  }
  const due = MergeOps.attemptDue(
    access,
    message.number,
    await MergeReviewers.reviewersToMerge(access, message.number),
  );
  if (due === null) return;
  const { auto } = due;
  const answer = await enablerOf(access, message.number, pull.baseRef, now);
  if (answer === null) return;
  const out = await MergePath.merge(
    access,
    {
      acting: actingOf(access, answer),
      bypass: false,
      paths: answer.paths,
      auto: true,
    },
    message.number,
    {
      method: auto.method,
      commitTitle: auto.commitTitle ?? undefined,
      commitMessage: auto.commitMessage ?? undefined,
    },
  );
  if (out.ok) return;
  if (out.type === "hooks")
    MergeOps.autoMergeRefused(
      access,
      message.number,
      { refused: "hooks", lines: out.message.split("\n") },
      Date.now(),
    );
  else if (out.type === "paths" || out.type === "over-limit")
    MergeOps.autoMergeRefused(
      access,
      message.number,
      { refused: "paths", reason: out.message },
      Date.now(),
    );
  else
    console.info(
      "merge/auto: pull " +
        String(message.number) +
        " waits: " +
        wordsShown(out.message),
    );
}

/** merge/sweep: one step. Never lets a throw out; the sweep's mark stays set, so it reschedules. */
function receiveMergeSweep(
  access: Repo.ContextAccess,
  message: MergeSweepMessage,
): void {
  const now = Date.now();
  try {
    MergeOps.sweep(access, now);
  } catch (error) {
    console.error(
      failureLine("merge/sweep failed; retrying in an hour", error),
    );
    QueueSql.enqueue(access.context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + SWEEP_RETRY_MS,
      failing: true,
    });
  }
}

async function receiveMergeMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: MergeMessage,
): Promise<void> {
  const access: Repo.ContextAccess = {
    context: receive.context,
    claims: undefined,
    iss: undefined,
  };
  switch (message.type) {
    case "merge/compute":
      try {
        await receiveMergeCompute(access, message);
      } catch (error) {
        again(access, message, error);
      }
      return;
    case "merge/base":
      return walkStep(access, message.baseRef, Date.now(), message.tries);
    case "merge/head-gone":
      return MergeHeadGone.headGone(access, message, Date.now());
    case "merge/auto":
      // Before anything that can fail: a mark left by an attempt that failed would keep every later cause from
      // queuing one, and auto-merge would never go again.
      MergeSql.clearAttempt(access.context.sql, message.number);
      try {
        await receiveMergeAuto(access, message);
      } catch (error) {
        again(access, message, error);
      }
      return;
    case "merge/sweep":
      receiveMergeSweep(access, message);
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

const mergePolicies: Queue.Policies<MergeMessage> = {
  "merge/compute": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Ordered behind the push that queued it and coalesced per pull: lost, the pull request would say it's checking until the next push or base move, so one that fails goes again later, by its own message (again). Engine, directory batch, Tenant team lookup, a fork head's loan of its packs (forks/lend), and the Tenant's roles of the code owners it asks to review, once per head (merge-compute.ts askOwners).",
    cost: 5,
    // Rows: at most 119 R / 24 W in the rows and system suites, and 585 R / 79 W in one api suite run
    // (2026-12-20), and a quarter more. That run put 31 items on the event log's streams (124 R /
    // 62 W) from one compute; which work asked for them isn't known yet (#220). The overlap check's
    // cold page of recent branches is PAGE + 1 at most once a wake (overlaps-ops.ts recentOf).
    rows: { read: 740, written: 100 },
  },
  "merge/base": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A moved base's walk, a page of open pull requests a step, so no step grows with them: one engine call (base-moved), and a merge/compute queued for each the move can have changed. Where it is lives in merge_walks; lost, every open pull request into the base would say it's being checked until the base's next move. A deleted base's are moved or closed instead, a page a step, with one engine call (same-change) when one of them has approvals or auto-merge to keep.",
    cost: 1,
    // Most for a deleted base's page of five, two approvals and auto-merge on each: about 900 read and 138 written where they
    // stay, 1,282 and 276 where they go, measured.
    rows: { read: 1_400, written: 420 },
  },
  "merge/head-gone": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A deleted branch's open pull requests, closed a page a step: lost, they'd stay open and could still merge, though whoever deleted the branch dropped the work. For a fork's branch, one call asks the fork whether it's still gone.",
    cost: 1,
    // A page closed costs what one closed by its base's deletion does (merge-base-gone.ts).
    rows: { read: 700, written: 420 },
  },
  "merge/auto": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Queued when a pull with auto-merge may have become mergeable (a check, a review, a compute), coalesced by its mark, which clears first: lost, auto-merge would stay on and do nothing, so one that fails goes again later, by its own message (again). can() as the enabler 1, the reviewers' roles ≤1 (merge-reviewers.ts), then MergePath's ≤12 (merge-path.ts), or on a queue's base the path check's ≤2 (forks/lend, the dry run).",
    cost: 14,
    // One pull's merge, or its entry in a queue: 348 read and 96 written merging, 118 and 32 entering,
    // the same beside 100 other open pulls, measured. `each`: a commit a rebase replays, as PUT
    // /pulls/:number/merge has it (merge-routes.ts).
    rows: {
      read: 420,
      written: 120,
      each: { read: 3, written: 3, most: REBASE_COMMITS },
    },
  },
  "merge/sweep": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version past the window, counted against the payer.",
    cost: 0,
    // A page of SWEEP_PAGE versions deleted, each with its index row: 507 read and 106 written for a
    // full page, however many are kept for later, measured.
    rows: { read: 600, written: 120 },
  },
};

export type {
  MergeMessage as Message,
  MergeComputeMessage as ComputeMessage,
  MergeBaseMessage as BaseMessage,
  MergeAutoMessage as AutoMessage,
  MergeSweepMessage as SweepMessage,
};
export {
  receiveMergeMessage as receive,
  mergePolicies as policies,
  enablerLost,
};
