// The removal aspect's queued work: what's left of taking away an account nobody ever used.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as RemovalOps from "./removal-ops.ts";

type RemovalMessage = RemovalOps.Message;

const removalPolicies: Queue.Policies<RemovalMessage> = {
  "removal/step": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Once the directory has let the login go, the account's ways to sign in, the administrator's record and its waiting invitations must follow, and nothing else carries them. Queued with the mark, so a request that dies leaves it to this. Removal keeps the step; the receiver never throws, and queues its own successor while anything is owed.",
    cost: RemovalOps.STEP_COST,
    rows: { read: 40, written: 20 },
  },
};

async function receiveRemovalMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: RemovalMessage,
): Promise<void> {
  await RemovalOps.step(access.context, message);
}

export type { RemovalMessage as Message };
export { removalPolicies as policies, receiveRemovalMessage as receive };
