// What the question before deleting an organization says of the plan it pays for
// (lib/billing.ts, githost/githost#862).
import assert from "node:assert/strict";
import { test } from "node:test";
import { planEndsWords } from "../src/lib/billing.ts";
import type { BillingView } from "../src/lib/api.ts";

const paying = (
  subscription: Partial<NonNullable<BillingView["subscription"]>> | null,
): BillingView =>
  ({
    plan: "team",
    plans: [{ name: "team", label: "Team" }],
    hasCustomer: true,
    subscription:
      subscription === null
        ? null
        : {
            status: "active",
            plan: "team",
            cancelAtPeriodEnd: false,
            currentPeriodEnd: Date.UTC(2027, 0, 15, 12) / 1000,
            ...subscription,
          },
    paymentFailedAt: null,
  }) as BillingView;

void test("a plan paid up isn't renewed, and lasts until the date it's paid to", () => {
  assert.match(
    planEndsWords(paying({})) ?? "",
    /^Team isn't renewed, so nothing more is charged\. If you restore the organization before .*15.*2027, it has Team until then\.$/,
  );
  assert.equal(
    planEndsWords(paying({ currentPeriodEnd: null })),
    "Team isn't renewed, so nothing more is charged.",
  );
});

void test("a plan whose payment failed ends now", () => {
  assert.equal(
    planEndsWords(paying({ status: "past_due" })),
    "Team is canceled now, and its failed payment isn't tried again.",
  );
});

void test("nothing is said where it pays for nothing", () => {
  assert.equal(planEndsWords(null), null);
  assert.equal(planEndsWords(paying(null)), null);
  assert.equal(planEndsWords(paying({ status: "canceled" })), null);
});
