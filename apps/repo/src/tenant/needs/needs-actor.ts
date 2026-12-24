// The needs aspect's queued work: telling a person how their agents here stand. The message is the mark: every
// change that could matter ensures it (listing-sql.ts), so a hundred at once are one telling.
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as NeedsOps from "./needs-ops.ts";
import * as Needs from "./needs.ts";

interface NeedsTellMessage {
  readonly type: "needs/tell";
  readonly person: number;
}

const needsPolicies: Queue.Policies<NeedsTellMessage> = {
  "needs/tell": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Nothing else says that what this person was last told has changed: lost, their Home would go on saying none of their agents is stuck, or that one is. It makes no call: what it tells goes through the outbox (views/deliver).",
    cost: 0,
    // Three lists of MAX_COUNTED, each row through its index, the agent whose move each would be and whether its
    // person wrote to it since, and for
    // each of those named what it still asks (8 questions in messages at 2, 8 in comments at 3), or the one it asked last.
    rows: {
      read: 12 * Needs.MAX_COUNTED + 76 * Needs.MAX_NAMED + 60,
      written: 12,
    },
  },
};

function receiveNeedsMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: NeedsTellMessage,
): void {
  NeedsOps.tell(access.context, message.person, Date.now());
}

export type { NeedsTellMessage as Message };
export { needsPolicies as policies, receiveNeedsMessage as receive };
