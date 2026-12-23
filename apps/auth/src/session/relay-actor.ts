// The queued message that asks the other objects whether what's open into this Account's machines may stay open
// (shell-relay.ts): each minute while anything is, and none once nothing is.
//
// It carries nothing. What's open is in memory, so after a deploy or an eviction, which close it all, the message
// finds nothing and queues no other. That also makes it safe on a version that has never heard of it.
//
// - ShellRelay.askAway: ASKED_MOST sign-ins and tokens at most, ASK_COST calls each, side by side.
//
// Must not be lost: without it nothing asks again. It never throws: one that can't be asked is noted on what it
// opened, and asked again at the next.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as ShellRelay from "./shell-relay.ts";

interface RelayAskMessage {
  readonly type: "relay/ask";
}

const relayPolicies: Queue.Policies<RelayAskMessage> = {
  "relay/ask": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued as a terminal or a tunnel into a machine opens, and each minute while any is open: how one closes once the sign-in or token that opened it has ended, or its person has left the agent's organization, which only other objects know. In a lane of its own, so nothing else's failure holds it up. The receiver never throws: one that can't be asked is asked again at the next.",
    cost: ShellRelay.ASKED_MOST * ShellRelay.ASK_COST,
    // Measured: 3 R and 2 W, however many are open. Each one it closes is recorded on the agent's stream besides, as
    // any visit's end is: about 11 W.
    rows: { read: 10, written: 2 },
  },
};

async function receiveRelayMessage(
  { context }: Queue.ReceiveAccess<Account.Context>,
  _message: RelayAskMessage,
): Promise<void> {
  // One map for the whole asking: two sign-ins of one person's ask their organization once.
  await ShellRelay.askAway(
    { context, rid: crypto.randomUUID(), asked: new Map() },
    Date.now(),
  );
}

export type { RelayAskMessage as Message };
export { receiveRelayMessage as receive, relayPolicies as policies };
