// The runner aspect's queued work:
//
// - runner/removed: closing a removed runner's RunnerQueue, queued in the transaction that revokes its
//   row, so the queue hears of the removal whatever becomes of the request that removed it. api and web
//   revoke the queue themselves right after, which closes its socket at once in the common case; this is
//   what makes sure it's closed when they don't get that far.
// - runner/back: a computer that was offline connected again, so the line that said it went offline,
//   with agents on it, now says it's back and leaves its people's lists (githost#229). Queued in the
//   transaction that records the connection, an organization's owners a page at a time.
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

type RunnerMessage = RunnerRemovedMessage | RunnerBackMessage;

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
};

async function receiveRunnerMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: RunnerMessage,
): Promise<void> {
  if (message.type === "runner/back")
    await RunnerOps.settleLost(access.context, message);
  else await RunnerOps.closeQueue(access.context, message);
}

export type {
  RunnerMessage as Message,
  RunnerBackMessage as BackMessage,
  RunnerRemovedMessage as RemovedMessage,
};
export { runnerPolicies as policies, receiveRunnerMessage as receive };
