// Billing in the web UI (docs/api/billing.md "Billing"): the billing box's two forms, the plan's
// shape, and what Stripe's return to the page says; the calls are lib/account/billing.ts's. Shown
// only where the host has billing, and only to the account's person or its org's owners: auth
// refuses everyone else.

import type { BillingView } from "./api.ts";
import { longDate } from "./format.ts";

/** The form actions BillingBox posts: `billing-checkout` (with `plan`) and `billing-portal`. */
export const BILLING_ACTIONS = ["billing-checkout", "billing-portal"] as const;

/** The action MachineTime's form posts, with `limit` in dollars, empty for none. */
export const MACHINE_LIMIT_ACTION = "machine-limit";

export const isBillingAction = (
  a: string,
): a is (typeof BILLING_ACTIONS)[number] =>
  (BILLING_ACTIONS as readonly string[]).includes(a);

/**
 * Back from paying, before Stripe's word has arrived: nothing is offered, so nobody buys a second
 * subscription while the first is on its way.
 */
export const isConfirming = (url: URL, b: BillingView | null): boolean =>
  b !== null &&
  b.hasCustomer &&
  !isPaying(b) &&
  url.searchParams.get("checkout") === "done";

/** What `?checkout=done|canceled` (Stripe's return) says, as the page's flash. */
export function checkoutNote(
  url: URL,
  b: BillingView | null,
): { kind: "ok" | "info"; text: string } | null {
  const c = url.searchParams.get("checkout");
  if (isConfirming(url, b))
    return {
      kind: "ok",
      text: "Thank you. Your plan changes as soon as Stripe confirms the payment, usually within a few seconds. This page shows it then; if it hasn't after a minute, reload it.",
    };
  if (c === "done" && b !== null && isPaying(b))
    return { kind: "ok", text: "Thank you. Your new plan is in force." };
  if (c === "canceled")
    return {
      kind: "info",
      text: "Checkout was canceled, and nothing was charged.",
    };
  return null;
}

/** A usage warning past 80% or 100% of what the plan includes. */
export interface PlanWarning {
  code: "storage_warning" | "ci_minutes_warning";
  level: 80 | 100;
  message: string;
}

/** An account's plan and this month's usage, as PlanUsage shows it. */
export interface PlanJson {
  account: string;
  plan: {
    name: string;
    label: string;
    description: string | null;
    price: string | null;
  };
  period: { name: string; start: string; end: string };
  ci_minutes: {
    used: number;
    included: number | null;
    refused_at: number | null;
  };
  storage: {
    used_bytes: number;
    included_bytes: number | null;
    refused_at_bytes: number | null;
  };
  repositories: { count: number; included: number | null };
  agents: { count: number; included: number | null };
  warnings: PlanWarning[];
}

/** Subscription statuses that keep the paid plan (auth's rule, apps/auth/src/billing/billing.ts). */
const ENTITLED = new Set(["active", "trialing", "past_due"]);

/** Whether the account is paying for its plan now. */
export const isPaying = (b: BillingView): boolean =>
  b.subscription !== null && ENTITLED.has(b.subscription.status);

/**
 * The plans it can buy: none while it pays for one (it changes that in Stripe's portal), and never
 * the plan it's already on, as when an administrator set it.
 */
export const offersOf = (b: BillingView): BillingView["plans"] =>
  isPaying(b) ? [] : b.plans.filter((p) => p.purchasable && p.name !== b.plan);

/** Whether Stripe is still trying to take the last payment, which failed. */
export const isFailing = (b: BillingView): boolean =>
  b.subscription !== null && b.subscription.status === "past_due";

/**
 * Whether it has another plan to go to: one to buy, or its subscription to change in Stripe. Not
 * while Stripe has a payment to confirm, when the page offers nothing.
 */
export const mayChangePlan = (url: URL, b: BillingView): boolean =>
  !isConfirming(url, b) && (isPaying(b) || offersOf(b).length > 0);

/**
 * Whether the paid plan was lost to a failed payment: Stripe leaves the subscription unpaid or
 * cancels it, as its owner has set. A payment that goes through clears `paymentFailedAt`.
 */
export const isLapsed = (b: BillingView): boolean =>
  b.subscription !== null &&
  !isPaying(b) &&
  (b.subscription.status === "unpaid" || b.paymentFailedAt !== null);

/** How any other subscription that no longer holds came to that, from Stripe's status for it. */
export function endedWords(status: string): string {
  switch (status) {
    case "incomplete":
    case "incomplete_expired":
      return "The first payment didn't go through";
    case "paused":
      return "The subscription is paused";
    default:
      return "The subscription has ended";
  }
}

/**
 * What deleting an organization does to the plan it pays for (githost/githost#862, auth's billing/end), before it's
 * done; null where it pays for none. One paid up lasts until the date it's paid to, whoever has the organization then.
 */
export function planEndsWords(b: BillingView | null): string | null {
  const s = b?.subscription ?? null;
  if (b === null || s === null) return null;
  const label = b.plans.find((p) => p.name === s.plan)?.label ?? "paid";
  if (s.status === "past_due")
    return `The ${label} plan is canceled now, and its failed payment isn't tried again.`;
  if (s.status === "unpaid" || s.status === "paused")
    return `The ${label} plan is canceled now.`;
  if (s.status !== "active" && s.status !== "trialing") return null;
  // Never "nothing more is charged": the difference for a plan changed mid-period can still be collected at its end.
  const isnt = `The ${label} plan isn't renewed, so you don't pay for another period`;
  return s.currentPeriodEnd === null
    ? `${isnt}.`
    : `${isnt}. If you restore the organization before ${longDate(s.currentPeriodEnd * 1000)}, it has the plan until then.`;
}

/** What a workflow's jobs took on cloud machines: "312 jobs, 41 hours", or in minutes below an hour and a half. */
export function jobsTook({
  jobs,
  ms,
}: {
  readonly jobs: number;
  readonly ms: number;
}): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const time =
    minutes < 90
      ? `${String(minutes)} min`
      : `${Math.round(minutes / 60).toLocaleString("en-US")} hours`;
  return `${jobs.toLocaleString("en-US")} ${jobs === 1 ? "job" : "jobs"}, ${time}`;
}
