// The billing aspect's queued work: a Stripe event, applied one at a time, and the end of what a deleted
// organization pays for (billing-ops.ts).
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import type * as Plan from "../plan/plan.ts";
import * as BillingOps from "./billing-ops.ts";

/** Apply one accepted Stripe event: re-read its subscription and set the plan it entitles. */
interface BillingStripeMessage {
  readonly type: "billing/stripe";
  readonly event: Plan.BillingEventPointer;
}

/** End one subscription of a deleted organization, and queue the next. */
interface BillingEndMessage {
  readonly type: "billing/end";
}

type BillingMessage = BillingStripeMessage | BillingEndMessage;

const billingPolicies: Queue.Policies<BillingMessage> = {
  "billing/stripe": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "A paid or lapsed subscription moves the payer's plan only through this: Stripe has its answer already and won't send the event again. Queued because Stripe delivers in no order, so events are applied one at a time from Stripe's current state, and a Stripe outage is retried for as long as Stripe retries its own deliveries.",
    // Stripe's subscription read, and the plan's delivery to the Tenant.
    cost: 2,
    // One subscription's rows and the plan it sets: measured in auth's own suite (2026-12-20).
    rows: { read: 70, written: 20 },
    // 10 s doubling to 6 h: about three and a half days in all, as long as Stripe retries.
    retry: { attempts: 24, baseMs: 10_000, capMs: 6 * 3600_000 },
  },
  "billing/end": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "Queued with an organization's deletion: nothing else ends its subscription, and nobody can reach its billing page to do it. It reads what Stripe says first, so running it again ends nothing twice, and it does nothing once the organization is restored.",
    // The subscription read, and ended. 8 R and 2 W measured; more where there's another to end after it.
    cost: 2,
    rows: { read: 20, written: 10 },
    // As an event's: a Stripe outage of days still ends it.
    retry: { attempts: 24, baseMs: 10_000, capMs: 6 * 3600_000 },
  },
};

async function receiveBillingMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: BillingMessage,
): Promise<void> {
  switch (message.type) {
    case "billing/stripe":
      await BillingOps.applyEvent(access.context, message.event);
      return;
    case "billing/end":
      await BillingOps.endNext(access.context);
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

export type { BillingMessage as Message };
export { billingPolicies as policies, receiveBillingMessage as receive };
