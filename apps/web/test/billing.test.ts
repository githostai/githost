// What an account's billing offers: never a plan it's on, and none beside one it pays for.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkoutNote,
  isConfirming,
  isLapsed,
  isPaying,
  mayChangePlan,
  offersOf,
} from "../src/lib/billing.ts";
import type { BillingView } from "../src/lib/api.ts";

const limits = {
  ciMinutes: null,
  storage: null,
  repositories: null,
  agents: null,
};
const plan = (name: string, purchasable: boolean) => ({
  name,
  label: name,
  price: null,
  description: null,
  limits,
  purchasable,
});
const view = (on: string, status: string | null): BillingView => ({
  plan: on,
  plans: [plan("free", false), plan("paid", true), plan("team", true)],
  hasCustomer: status !== null,
  subscription:
    status === null
      ? null
      : {
          status,
          plan: on,
          cancelAtPeriodEnd: false,
          currentPeriodEnd: null,
        },
  paymentFailedAt: null,
});
const plain = new URL("http://127.0.0.1/settings/billing");
const names = (b: BillingView) => offersOf(b).map((p) => p.name);

void test("an account that pays for nothing is offered what's sold, but not the plan it's on", () => {
  assert.deepEqual(names(view("free", null)), ["paid", "team"]);
  assert.deepEqual(names(view("paid", null)), ["team"]);
  assert.deepEqual(names(view("free", "canceled")), ["paid", "team"]);
});

void test("one that pays, or whose card is being tried again, changes plan in Stripe", () => {
  for (const status of ["active", "trialing", "past_due"]) {
    assert.ok(isPaying(view("paid", status)), status);
    assert.deepEqual(names(view("paid", status)), [], status);
    assert.ok(mayChangePlan(plain, view("paid", status)), status);
  }
});

void test("with nothing sold, there's no other plan to point to", () => {
  const b = { ...view("free", null), plans: [plan("free", false)] };
  assert.ok(!mayChangePlan(plain, b));
});

void test("a plan lost to a failed payment says so, whether Stripe left it unpaid or canceled it", () => {
  const failed = { paymentFailedAt: 1 };
  assert.ok(isLapsed(view("free", "unpaid")));
  assert.ok(isLapsed({ ...view("free", "canceled"), ...failed }));
  assert.ok(!isLapsed(view("free", "canceled")), "they canceled it");
  assert.ok(!isLapsed({ ...view("paid", "past_due"), ...failed }), "not yet");
  assert.ok(!isLapsed(view("free", null)));
});

void test("back from paying, it waits for Stripe's word and then says the plan is in force", () => {
  const done = new URL("http://127.0.0.1/settings/billing?checkout=done");
  const paidNotYet = { ...view("free", null), hasCustomer: true };
  assert.ok(isConfirming(done, paidNotYet));
  assert.ok(!mayChangePlan(done, paidNotYet), "no plan offered meanwhile");
  assert.ok(mayChangePlan(plain, paidNotYet));
  assert.match(checkoutNote(done, paidNotYet)?.text ?? "", /as soon as Stripe/);
  assert.ok(!isConfirming(done, view("paid", "active")));
  assert.match(
    checkoutNote(done, view("paid", "active"))?.text ?? "",
    /in force/,
  );
  // Never been to Stripe: a typed address says nothing.
  assert.equal(checkoutNote(done, view("free", null)), null);
  assert.ok(!isConfirming(plain, paidNotYet));
});
