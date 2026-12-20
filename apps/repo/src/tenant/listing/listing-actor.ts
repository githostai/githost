// The listing aspect's queued work: adding up what its rows heard of spend (spend-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as SpendOps from "./spend-ops.ts";

type ListingMessage = SpendOps.StepMessage;

const listingPolicies: Queue.Policies<ListingMessage> = {
  "listing/spend": {
    kind: "may-be-dropped",
    why: "Adds up what the listing rows heard since it last ran. Dropped, what they heard waits on the rows (spend_pending) for the next, which the next spend queues. Rows only, no calls.",
    cost: 0,
    rows: SpendOps.STEP_MOST,
  },
};

function receiveListingMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  _message: ListingMessage,
): void {
  SpendOps.step(access.context, Date.now());
}

export type { ListingMessage as Message };
export { listingPolicies as policies, receiveListingMessage as receive };
