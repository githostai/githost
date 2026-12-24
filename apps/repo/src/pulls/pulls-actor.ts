// The pulls aspect's actor messages (queue.ts's conventions):
// - pulls/sweep, the retention sweep. A kept version arms it through the aspect's mark
//   (PullsOps.keep), so a burst of edits enqueues one message; each run purges one bounded page and
//   schedules the next, or clears the mark.
// - pulls/lines, a moved head's or base's follow-up: where the line comments are now, and which are
//   outdated (pulls-lines.ts). The transaction that moved it can't read the engine.
// - pulls/files, a moved head's or base's follow-up: comments on whole files that have left the
//   pull request (pulls-files.ts).
// - pulls/told, a merge or a request for changes on an agent's pull request, for its Account (pulls-told.ts).
// - pulls/commits, a merge's follow-up: the commits it brought in (pulls-commits.ts).
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as IssuesClosing from "../issues/issues-closing.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsCommits from "./pulls-commits.ts";
import * as PullsFiles from "./pulls-files.ts";
import * as PullsLines from "./pulls-lines.ts";
import * as PullsOps from "./pulls-ops.ts";
import * as PullsTold from "./pulls-told.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;

interface PullsSweepMessage {
  readonly type: "pulls/sweep";
}

type PullsMessage =
  | PullsSweepMessage
  | PullsLines.Message
  | PullsFiles.Message
  | PullsCommits.Message
  | PullsTold.Message;

/**
 * pulls/sweep: one step. It never lets a throw out: a failed step rolls back, and the mark stays set,
 * so it schedules its own retry (nothing else would enqueue it while the mark is set).
 */
function receivePullsSweep(
  context: Repo.Context,
  message: PullsSweepMessage,
): void {
  const now = Date.now();
  try {
    // The freed bytes go off the payer's usage with the shell's stored-bytes counter.
    PullsOps.sweep({ context, claims: undefined, iss: undefined }, now);
  } catch (error) {
    console.error(
      failureLine("pulls/sweep failed; retrying in an hour", error),
    );
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + SWEEP_RETRY_MS,
      failing: true,
    });
  }
}

async function receivePullsMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: PullsMessage,
): Promise<void> {
  switch (message.type) {
    case "pulls/sweep":
      receivePullsSweep(access.context, message);
      return;
    case "pulls/lines":
      await PullsLines.step(access.context, message);
      return;
    case "pulls/files":
      await PullsFiles.step(access.context, message);
      return;
    case "pulls/commits":
      await PullsCommits.step(access.context, message);
      return;
    case "pulls/told":
      await PullsTold.step(access.context, message);
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

const pullsPolicies: Queue.Policies<PullsMessage> = {
  "pulls/sweep": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version and tombstone past the window, counted against the payer.",
    cost: 0,
    // A page of versions and review comments, with SWEEP_ATTACHED reactions: measured at 4,899 read and
    // 1,302 written when every page is full.
    rows: { read: 6_000, written: 1_600 },
  },
  "pulls/lines": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "Queued because the transaction that moves a pull's head or base can't read the engine. Lost, review comments would keep the line they had before the push and show against the wrong text, until the next push. A failed read schedules its own retry, and the last one outdates the comments it couldn't place.",
    // The engine's lines call for a page of comments, and a fork head's loan.
    cost: 2,
    // Its items are the page's comments.
    rows: {
      read: 24,
      written: 6,
      each: { read: 10, written: 2, most: PullsLines.PAGE },
    },
  },
  "pulls/files": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "Queued because the transaction that moves a pull's head or base can't read the engine. Lost, a comment on a whole file would read as current after the file left the pull request, until the next push. A failed read schedules its own retry.",
    // The mergeability call that reads the pull's paths, and a fork head's loan.
    cost: 2,
    rows: { read: 16, written: 2 },
  },
  "pulls/told": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Lost, an agent's goal waits for its person's Done after they merged what shows it, or for a Not yet they said in a review, and the agent waits for a review of what's merged. Queued because the transaction that records either can't send.",
    // The owner's login, and the send.
    cost: 2,
    rows: { read: 10, written: 5 },
  },
  "pulls/commits": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A page of a merged pull's commits, kept so each names the pull: queued in the merge's transaction, a page a step, PULL_COMMITS_MAX in all. A failed read is asked again, and after five its pull is passed over. Lost, those commits wouldn't name it until the next merge.",
    // A fork head's loan and the engine's log.
    cost: 2,
    // Its items are the page's commits: measured at 156 R / 102 W for a page of 100, 58 R / 3 W for none
    rows: {
      read: 80,
      written: 12,
      each: { read: 2, written: 2, most: IssuesClosing.CLOSING_PAGE },
    },
  },
};

export type { PullsMessage as Message, PullsSweepMessage as SweepMessage };
export { receivePullsMessage as receive, pullsPolicies as policies };
