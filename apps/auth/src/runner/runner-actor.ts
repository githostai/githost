// The runner aspect's queued work:
//
// - runner/removed: closing a removed runner's RunnerQueue, queued in the transaction that revokes its
//   row, so the queue hears of the removal whatever becomes of the request that removed it. api and web
//   revoke the queue themselves right after, which closes its socket at once in the common case; this is
//   what makes sure it's closed when they don't get that far.
// - runner/ends: a computer added with a person's token is looked at when its end comes, and removed
//   then (githost#549). Queued with the computer, and again whenever its end comes earlier.
// - runner/added-by: whoever added computers here may no longer add one (they left the organization,
//   aren't its owner, or their account ended); what they added ends, a page a step.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as RunnerOps from "./runner-ops.ts";

/** Revoke the RunnerQueue of the removed runner `runnerId`; `attempt`: failures before it. */
interface RunnerRemovedMessage {
  readonly type: "runner/removed";
  readonly runnerId: string;
  readonly attempt?: number | undefined;
}

/** Remove computer `runnerId` if its end has come. */
interface RunnerEndsMessage {
  readonly type: "runner/ends";
  readonly runnerId: string;
}

/** End the computers `memberId` added here by `at`, a page; queued again while there may be more. */
interface RunnerAddedByMessage {
  readonly type: "runner/added-by";
  readonly memberId: number;
  readonly at: number;
}

type RunnerMessage =
  | RunnerRemovedMessage
  | RunnerEndsMessage
  | RunnerAddedByMessage;

const runnerPolicies: Queue.Policies<RunnerMessage> = {
  "runner/removed": {
    kind: "must-not-be-lost",
    why: "Queued with the revoke of a runner's row: the row stops its credential, but only its RunnerQueue's revoke closes the socket the computer may still hold and stops the queue handing it jobs, and the computer can't ask for that itself once its credential is refused. api and web revoke the queue right after the row, and this is what still does it when they don't. The receiver never throws: a revoke that fails queues its own successor with backoff until the queue has it, since it's idempotent there; a queue that isn't there (404) has nothing to close.",
    cost: 1,
    // The account and the runner's row read; a failed revoke's successor queued.
    rows: { read: 4, written: 3 },
  },
  "runner/ends": {
    kind: "must-not-be-lost",
    why: "A computer added with a person's token stops at its end at every verify, but only its removal closes the socket it may hold and ends the sessions running there, so the removal at its end mustn't be lost. Synchronous and idempotent: a computer already removed, or whose end isn't due, is left.",
    cost: 0,
    // The account and the runner's row read; the row revoked, with its index entries, its audit entry and
    // the queued close: 16 R, 17 W (token-computers.test.ts).
    rows: { read: 30, written: 24 },
  },
  "runner/added-by": {
    kind: "must-not-be-lost",
    why: "Whoever added these computers may no longer add one here, so what they added mustn't go on taking this account's work. A page of them a step, each removed through revokeRow, as any removal is; the next page is queued while there may be more. Idempotent: a removed computer isn't found again.",
    cost: 0,
    // A page (Runner.ENDED_PAGE, 20) of computers, each revoked with its audit entry and queued close, and
    // the next page queued: 31 R, 29 W for two (token-computers.test.ts), so 310 and 290 for a page, and a fifth more.
    rows: { read: 380, written: 350 },
  },
};

async function receiveRunnerMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: RunnerMessage,
): Promise<void> {
  switch (message.type) {
    case "runner/removed":
      await RunnerOps.closeQueue(access.context, message);
      return;
    case "runner/ends":
      RunnerOps.endIfDue(access.context, message, Date.now());
      return;
    case "runner/added-by":
      RunnerOps.endAddedByStep(access.context, message, Date.now());
      return;
  }
}

export type {
  RunnerMessage as Message,
  RunnerRemovedMessage as RemovedMessage,
  RunnerEndsMessage as EndsMessage,
  RunnerAddedByMessage as AddedByMessage,
};
export { runnerPolicies as policies, receiveRunnerMessage as receive };
