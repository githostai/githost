// The runner aspect's queued work:
//
// - runner/removed: closing a removed runner's RunnerQueue, queued in the transaction that revokes its
//   row, so the queue hears of the removal whatever becomes of the request that removed it. api and web
//   revoke the queue themselves right after, which closes its socket at once in the common case; this is
//   what makes sure it's closed when they don't get that far.
// - runner/back: a computer that was offline connected again, so the line that said it went offline,
//   with agents on it, now says it's back and leaves its people's lists (githost#229). Queued in the
//   transaction that records the connection, an organization's owners a page at a time.
// - runner/added-by: at an organization, whoever added computers here may no longer add one (they left
//   it, were made a member, or their account was revoked), so those they added end.
// - runner/adder-gone: at a person, their account was revoked, so each organization they own is told
//   (POST /runners/adder-gone, which queues its runner/added-by), a page at a time.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as RunnerOps from "./runner-ops.ts";

/** Revoke the RunnerQueue of the removed runner `runnerId`; `attempt`: failures before it. */
interface RunnerRemovedMessage {
  readonly type: "runner/removed";
  readonly runnerId: string;
  readonly attempt?: number | undefined;
}

/** Settle the line computer `runnerId`'s going offline at `leftAt` made, for the owners after `after`. */
interface RunnerBackMessage {
  readonly type: "runner/back";
  readonly runnerId: string;
  readonly leftAt: number;
  /** When it connected again: the event of this settling. */
  readonly at: number;
  readonly after: number;
}

/** End the computers `memberId` added here by `at`. */
interface RunnerAddedByMessage {
  readonly type: "runner/added-by";
  readonly memberId: number;
  readonly at: number;
}

/**
 * Tell the organizations this person owns, with ids past `after`, that they were revoked at `at`;
 * `again`: the walk's second time round, which queues no third.
 */
interface RunnerAdderGoneMessage {
  readonly type: "runner/adder-gone";
  readonly at: number;
  readonly after: number;
  readonly again: boolean;
}

type RunnerMessage =
  | RunnerRemovedMessage
  | RunnerBackMessage
  | RunnerAddedByMessage
  | RunnerAdderGoneMessage;

const runnerPolicies: Queue.Policies<RunnerMessage> = {
  "runner/removed": {
    kind: "must-not-be-lost",
    why: "Queued with the revoke of a runner's row: the row stops its credential, but only its RunnerQueue's revoke closes the socket the computer may still hold and stops the queue handing it jobs, and the computer can't ask for that itself once its credential is refused. api and web revoke the queue right after the row, and this is what still does it when they don't. The receiver never throws: a revoke that fails queues its own successor with backoff until the queue has it, since it's idempotent there; a queue that isn't there (404) has nothing to close.",
    cost: 1,
    // The account and the runner's row read; a failed revoke's successor queued.
    rows: { read: 4, written: 3 },
  },
  "runner/back": {
    kind: "may-be-dropped",
    why: "Turns the line that said a computer went offline with agents on it into \"back online\" and takes it off its people's lists. Lost, the line goes on saying offline while the list of computers and the computer's page say it's back: wrong, but nothing is stranded. A person's own is one delivery; an organization's owners are a page at a time, each page its own message, as notice/page's are. A delivery is idempotent by its event, and changes only a line that's there, so a retried page repeats nothing.",
    cost: NoticeOps.PAGE_COST,
    // The account and the runner's row read; the next page queued, for an organization.
    rows: { read: 10, written: 3 },
  },
  "runner/added-by": {
    kind: "must-not-be-lost",
    why: "Queued in the transaction that hears someone may no longer add a computer to this organization: they left it, were made a member, or their account was revoked. Lost, the computers they added go on taking the organization's work on a machine that's theirs. It ends each one through revokeRow, which queues that computer's runner/removed, and makes no call itself, so it can't fail part way; a repeat finds those already removed and changes nothing.",
    cost: 0,
    // The account and the organization's live computers read, at most Runner.MAX_RUNNERS; each ended one rewritten, its key dropped and its runner/removed queued.
    rows: { read: 1010, written: 4000 },
  },
  "runner/adder-gone": {
    kind: "must-not-be-lost",
    why: "Queued in the transaction that revokes a person: the organizations they own hear it a page at a time, so the computers they added there end. Lost, those computers go on taking work on a machine that's theirs after they've lost their standing. A failed step queues its successor from the last organization told. The walk goes round once more an hour later, for an organization the directory's copy of owners hadn't caught up with; telling one twice is harmless, since its runner/added-by finds nothing left.",
    cost: RunnerOps.ADDER_GONE_COST,
    // The account read; the next page queued.
    rows: { read: 4, written: 3 },
  },
};

async function receiveRunnerMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: RunnerMessage,
): Promise<void> {
  switch (message.type) {
    case "runner/back":
      return await RunnerOps.settleLost(access.context, message);
    case "runner/removed":
      return await RunnerOps.closeQueue(access.context, message);
    case "runner/added-by":
      return RunnerOps.endAddedBy(access.context, message, Date.now());
    case "runner/adder-gone":
      return await RunnerOps.adderGoneStep(access.context, message);
  }
}

export type {
  RunnerMessage as Message,
  RunnerBackMessage as BackMessage,
  RunnerAddedByMessage as AddedByMessage,
  RunnerAdderGoneMessage as AdderGoneMessage,
  RunnerRemovedMessage as RemovedMessage,
};
export { runnerPolicies as policies, receiveRunnerMessage as receive };
