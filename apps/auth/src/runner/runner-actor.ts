// The runner aspect's queued work:
//
// - runner/removed: closing a removed runner's RunnerQueue, queued in the transaction that revokes its
//   row, so the queue hears of the removal whatever becomes of the request that removed it. api and web
//   revoke the queue themselves right after, which closes its socket at once in the common case; this is
//   what makes sure it's closed when they don't get that far.
// - runner/renamed: its owner called a computer something else; its RunnerQueue is told the name it has now.
// - runner/ends: a computer added with a person's token is looked at when its end comes, and removed
//   then (githost#549). Queued with the computer, and again whenever its end comes earlier.
// - runner/added-by: whoever added computers here may no longer add one (they left the organization,
//   aren't its owner, or their account ended); what they added ends, a page a step.
// - runner/org-gone: this organization was deleted; its computers are removed, a page a step.
// - runner/adder-gone: at a person, their account was revoked, so each organization they own is told
//   (POST /runners/adder-gone, which queues its runner/added-by), a page at a time.
// - runner/adder-gone-org: one of those organizations that couldn't be told, told again by itself.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import type { DeletedWhy } from "@githost/lib/codespace-deleted";
import * as RunnerOps from "./runner-ops.ts";

/**
 * Revoke the RunnerQueue of the removed runner `runnerId`; `attempt`: failures before it. `deleted`: a
 * codespace's, and why.
 */
interface RunnerRemovedMessage {
  readonly type: "runner/removed";
  readonly runnerId: string;
  readonly deleted?: DeletedWhy | undefined;
  readonly attempt?: number | undefined;
}

/** Tell computer `runnerId`'s RunnerQueue the name it has now; `attempt`: failures before it. */
interface RunnerRenamedMessage {
  readonly type: "runner/renamed";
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

/** End this deleted organization's computers, a page; queued again while there may be more. */
interface RunnerOrgGoneMessage {
  readonly type: "runner/org-gone";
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

/** Tell organization `orgId` that this person was revoked at `at`; `attempt`: failures before it. */
interface RunnerAdderGoneOrgMessage {
  readonly type: "runner/adder-gone-org";
  readonly at: number;
  readonly orgId: number;
  readonly attempt: number;
}

type RunnerMessage =
  | RunnerRemovedMessage
  | RunnerRenamedMessage
  | RunnerEndsMessage
  | RunnerAddedByMessage
  | RunnerOrgGoneMessage
  | RunnerAdderGoneMessage
  | RunnerAdderGoneOrgMessage;

const runnerPolicies: Queue.Policies<RunnerMessage> = {
  "runner/removed": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with the revoke of a runner's row: the row stops its credential, but only its RunnerQueue's revoke closes the socket the computer may still hold and stops the queue handing it jobs, and the computer can't ask for that itself once its credential is refused. api and web revoke the queue right after the row, and this is what still does it when they don't. The receiver never throws: a revoke that fails queues its own successor with backoff until the queue has it, since it's idempotent there; a queue that isn't there (404) has nothing to close.",
    cost: 1,
    // The account and the runner's row read; a failed revoke's successor queued.
    rows: { read: 4, written: 3 },
  },
  "runner/renamed": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued with the new name on a computer's row: its RunnerQueue keeps a copy, and tells the repositories whose workflows run on it. Lost, those go on calling it what it was. The name is read as it's sent, so whichever message lands last says the one it has. The receiver never throws: a failure queues its own successor with backoff until the queue has it; a computer removed meanwhile has nothing to tell. A 404 is tried again too, since a queue still on the last release doesn't know the route; after Runner.RENAMED_TRIES there's no queue, and it's let go.",
    cost: 1,
    // The account and the runner's row read; a failure's successor queued.
    rows: { read: 6, written: 3 },
  },
  "runner/ends": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "A computer added with a person's token stops at its end at every verify, but only its removal closes the socket it may hold and ends the sessions running there, so the removal at its end mustn't be lost. Synchronous and idempotent: a computer already removed, or whose end isn't due, is left.",
    cost: 0,
    // The account and the runner's row read; the row revoked, with its index entries, its audit entry and
    // the queued close: 16 R, 17 W (token-computers.test.ts).
    rows: { read: 30, written: 24 },
  },
  "runner/added-by": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Whoever added these computers may no longer add one here, so what they added mustn't go on taking this account's work. A page of them a step, each removed through revokeRow, as any removal is; the next page is queued while there may be more. Idempotent: a removed computer isn't found again.",
    cost: 0,
    // A page (Runner.ENDED_PAGE, 20) of computers, each revoked with its audit entry and queued close, and
    // the next page queued: 31 R, 29 W for two (token-computers.test.ts), so 310 and 290 for a page, and a fifth more.
    rows: { read: 380, written: 350 },
  },
  "runner/org-gone": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with the organization's deletion: nobody can reach its computers' page from then on, so nothing else would remove them, and each would keep a credential that works again if the organization were restored. A page a step, each removed through revokeRow, as any removal is; the next page is queued while there may be more. Idempotent: a removed computer isn't found again, and it does nothing once the organization is restored.",
    cost: 0,
    // As runner/added-by's page, and the mark read: 31 R, 24 W for two (token-computers.test.ts).
    rows: { read: 384, written: 350 },
  },
  "runner/adder-gone": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued in the transaction that revokes a person: the organizations they own hear it a page at a time, so the computers they added there end. Lost, those computers go on taking work on a machine that's theirs after they've lost their standing. An organization that can't be told is gone past and told by itself (runner/adder-gone-org), so it holds up no other; a page that can't be read is read again 30 s later, from the last organization told. The walk goes round once more an hour later, for an organization the directory's copy of owners hadn't caught up with; telling one twice is harmless, since its runner/added-by finds nothing left.",
    cost: RunnerOps.ADDER_GONE_COST,
    // The account read; the next page queued, and a message for each organization that failed.
    rows: { read: 4, written: 3 + 2 * RunnerOps.ADDER_GONE_PAGE },
  },
  "runner/adder-gone-org": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "One organization runner/adder-gone couldn't tell, told by itself so the rest weren't held up. Lost, the computers the person added there go on taking work after they've lost their standing. The receiver never throws: a failure queues its own successor with backoff, up to 10 minutes apart, until the organization has it; telling it twice changes nothing.",
    cost: 1,
    // The account read; a failure's successor queued.
    rows: { read: 4, written: 3 },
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
    case "runner/renamed":
      await RunnerOps.tellName(access.context, message);
      return;
    case "runner/ends":
      RunnerOps.endIfDue(access.context, message, Date.now());
      return;
    case "runner/added-by":
      RunnerOps.endAddedByStep(access.context, message, Date.now());
      return;
    case "runner/org-gone":
      RunnerOps.endWithOrgStep(access.context, Date.now());
      return;
    case "runner/adder-gone":
      await RunnerOps.adderGoneStep(access.context, message);
      return;
    case "runner/adder-gone-org":
      await RunnerOps.adderGoneOrgStep(access.context, message);
      return;
  }
}

export type {
  RunnerMessage as Message,
  RunnerAdderGoneMessage as AdderGoneMessage,
  RunnerAdderGoneOrgMessage as AdderGoneOrgMessage,
  RunnerRemovedMessage as RemovedMessage,
  RunnerRenamedMessage as RenamedMessage,
  RunnerEndsMessage as EndsMessage,
  RunnerAddedByMessage as AddedByMessage,
  RunnerOrgGoneMessage as OrgGoneMessage,
};
export { runnerPolicies as policies, receiveRunnerMessage as receive };
