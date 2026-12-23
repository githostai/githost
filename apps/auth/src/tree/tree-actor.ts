// The tree aspect's queued work: a revocation's saga (tree/step), which tells the listing this
// account's mark and revokes its children a page at a time, under TreeState's queued mark.
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as BelowOps from "./below-ops.ts";
import * as TreeOps from "./tree-ops.ts";

/** One step of what a revoke or a restore owes: the listing, then a page of the cascade. */
interface TreeStepMessage {
  readonly type: "tree/step";
}

/** A notice to whoever the agent answered to: its retirement, once its hand-back is done, or its adoption. */
interface TreeNoticeMessage extends TreeOps.TreeNotice {
  readonly type: "tree/notice";
}

type TreeMessage = TreeStepMessage | TreeNoticeMessage | BelowOps.Message;

const treePolicies: Queue.Policies<TreeMessage> = {
  "tree/step": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "A revoked account's agents must all be revoked, and its listing must say so: nothing else carries the cascade or the mark if this is lost. Queued because the cascade is too wide for a request and a failed call is tried again with backoff. TreeState keeps the work and the queued mark; the receiver never throws, and queues its own successor while anything is owed.",
    cost: TreeOps.STEP_COST,
    rows: { read: 30, written: 9 },
  },
  "tree/notice": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "The one line that says what a retirement left its creator, and what it couldn't (nothing else counts the items left unassigned), or that someone adopted their agent. Queued with the hand-back's last page, or with the adoption. The receiver never throws: a failure queues its own successor with backoff, and one refused for good is let go.",
    cost: 1,
    // Those that stopped below one somebody took over, besides: a page of them, read and then dropped.
    rows: { read: 20 + 2 * BelowOps.PAGE, written: 4 + BelowOps.PAGE },
  },
  "tree/below": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Whoever an agent answered to would never hear that it stopped as somebody took over one above it: nothing else says so. Queued with the change of its chain. The receiver never throws: a failure queues its own successor with backoff, for about an hour and a half.",
    cost: 1,
    rows: { read: 10, written: 4 },
  },
};

async function receiveTreeMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: TreeMessage,
): Promise<void> {
  switch (message.type) {
    case "tree/step":
      return await TreeOps.step(access.context);
    case "tree/notice":
      return await TreeOps.tellNotice(access.context, message);
    case "tree/below":
      return await BelowOps.say(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

export type { TreeMessage as Message };
export { treePolicies as policies, receiveTreeMessage as receive };
