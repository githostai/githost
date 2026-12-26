// The issues aspect's actor messages: issues/sweep, the retention sweep (queue.ts's conventions). A
// kept version arms it through the aspect's mark (IssuesOps.keep), so a burst of edits enqueues one
// message; each run purges one bounded page and schedules the next, or clears the mark.
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as IssuesAssignStart from "./issues-assign-start.ts";
import * as IssuesClosing from "./issues-closing.ts";
import * as IssuesDelete from "./issues-delete.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesDeps from "./issues-deps.ts";
import * as IssuesDepsAway from "./issues-deps-away.ts";
import * as IssuesSubs from "./issues-subs.ts";
import * as IssuesXref from "./issues-xref.ts";
import { LISTED_MOST } from "../packs/jobs-table.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;

interface IssuesSweepMessage {
  readonly type: "issues/sweep";
}

type IssuesMessage =
  | IssuesSweepMessage
  | IssuesClosing.ClosesMessage
  | IssuesClosing.PullClosesMessage
  | IssuesXref.Message
  | IssuesDelete.UnquoteMessage
  | IssuesSubs.SubLinkDropMessage
  | IssuesDepsAway.DepsAwayMessage
  | IssuesDeps.UnblockedMessage
  | IssuesAssignStart.Message;

/**
 * issues/sweep: one step. It never lets a throw out: a failed step rolls back, and the mark stays set,
 * so it schedules its own retry (nothing else would enqueue it while the mark is set).
 */
function receiveIssuesSweep(
  context: Repo.Context,
  message: IssuesSweepMessage,
): void {
  const now = Date.now();
  try {
    // The freed bytes go off the payer's usage with the shell's stored-bytes counter.
    IssuesOps.sweep({ context, claims: undefined, iss: undefined }, now);
  } catch (error) {
    console.error(
      failureLine("issues/sweep failed; retrying in an hour", error),
    );
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + SWEEP_RETRY_MS,
      failing: true,
    });
  }
}

function receiveIssuesMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: IssuesMessage,
): Promise<void> {
  switch (message.type) {
    case "issues/sweep":
      receiveIssuesSweep(access.context, message);
      return Promise.resolve();
    case "issues/closes":
      return IssuesClosing.closesStep(
        { context: access.context, claims: undefined, iss: undefined },
        message,
        Date.now(),
      );
    case "issues/pull-closes":
      return IssuesClosing.pullClosesStep(
        { context: access.context, claims: undefined, iss: undefined },
        message,
        Date.now(),
      );
    case "issues/unquote":
      IssuesDelete.receiveUnquote(access.context, message);
      return Promise.resolve();
    case "issues/xref-out":
      return IssuesXref.outStep(access.context, message, Date.now());
    case "issues/xref-send":
      return IssuesXref.sendStep(access.context, message);
    case "issues/assign-start":
      return IssuesAssignStart.receive(access.context, message);
    case "issues/sub-link-drop":
      return IssuesSubs.subLinkDropStep(access.context, message);
    case "issues/dep-tell":
      return IssuesDepsAway.tellStep(access.context, message);
    case "issues/dep-state":
      IssuesDepsAway.stateStep(
        { context: access.context, claims: undefined, iss: undefined },
        message,
      );
      return Promise.resolve();
    case "issues/unblocked":
      IssuesDeps.unblockedStep(
        { context: access.context, claims: undefined, iss: undefined },
        message,
        Date.now(),
      );
      return Promise.resolve();
    case "issues/deps-private":
      IssuesDepsAway.privateStep({
        context: access.context,
        claims: undefined,
        iss: undefined,
      });
      return Promise.resolve();
    default:
      return Queue.unknownMessage(message);
  }
}

const issuesPolicies: Queue.Policies<IssuesMessage> = {
  ...IssuesXref.policies,
  "issues/unquote": IssuesDelete.unquotePolicy,
  ...IssuesSubs.subLinkPolicies,
  ...IssuesDepsAway.depsAwayPolicies,
  ...IssuesDeps.unblockedPolicies,
  ...IssuesAssignStart.policies,
  "issues/sweep": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version and tombstone past the window, counted against the payer.",
    cost: 0,
    // A page of versions, comments, labels and milestones, with SWEEP_ATTACHED rows attached to each
    // kind: measured at 12,186 read and 2,500 written when every page is full, before each of its 600
    // reactions (SWEEP_ATTACHED, and a deleted issue's page) had a row in reactions_by_content too.
    rows: { read: 14_000, written: 3_600 },
  },
  "issues/closes": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A page of a default-branch move's commits read for closing keywords (issues-closing.ts): ordered after the move, and paged so no step grows with the push. The message is its record, and its range's row once a step leaves more to do; a failed read is counted and retried, and a range that keeps failing is dropped, logged. Lost, the issues it names would stay open.",
    // The engine's log and the directory's owner login. At most 15 read past a message's floor in the
    // rows and system suites: the pack list it reads is kept in memory until something writes packs.
    cost: 2,
    // Its items are the issues the commits name, CLOSES_PER_STEP a step: closing one is at most 73 read (an agent) and 15 written, measured with 50.
    rows: {
      read: 30 + LISTED_MOST,
      written: 6,
      each: { read: 77, written: 18, most: IssuesClosing.CLOSES_PER_STEP },
    },
  },
  "issues/pull-closes": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A page of a squash-merged pull's own commits read for closing keywords (issues-closing.ts), which the squash commit doesn't carry: queued by the closing pass in its transaction, a page a step, PULL_COMMITS_MAX in all. A failed read is retried. Lost, the issues those commits name would stay open.",
    // A fork head's loan, the engine's log and the directory's owner login.
    cost: 3,
    // Its items are the issues the commits name, CLOSES_PER_STEP at most: closing one is at most 73 read (an
    // agent) and 15 written, measured with 50. One of those read is the pull request that closed it, for what it offers to try
    // (issues-offers.ts).
    rows: {
      read: 20,
      written: 10,
      each: { read: 77, written: 18, most: IssuesClosing.CLOSES_PER_STEP },
    },
  },
};

export type { IssuesMessage as Message, IssuesSweepMessage as SweepMessage };
export { receiveIssuesMessage as receive, issuesPolicies as policies };
