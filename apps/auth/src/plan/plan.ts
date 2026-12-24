// The plan, billing and notice aspects' wire types. The plan's limits ride Account's stream to the
// payer's Tenant (`account/plan`), which admits and counts; Account reads usage back from the
// Tenant for display and billing, and keeps the agents limit itself.

import type { PlanLimitSetBy } from "@githost/lib/http-error";
import type * as PlanConfig from "@githost/lib/plan-config";

/** A change of plan: billing's (Stripe's events) or an administrator's. */
interface PlanChange {
  readonly plan: string;
  readonly source: "stripe" | "admin";
  readonly reason: string | null;
  /** When the change was decided (ms). */
  readonly at: number;
}

/** The plan set for a payer (PlanAssignment's row); none is the configured default. */
type PlanAssignment = {
  readonly accountId: number;
  readonly plan: string;
  readonly source: "stripe" | "admin";
  readonly reason: string | null;
  readonly changedAt: number;
};

/** PUT /plan's answer: the plan in force, its limits acked by the Tenant. */
interface PlanSet {
  readonly plan: string;
}

/** A warning: usage past 80% or 100% of a plan's number, not yet refused. */
interface PlanWarning {
  readonly code: "storage_warning" | "ci_minutes_warning";
  readonly level: 80 | 100;
  readonly planLabel: string;
  readonly used: number;
  readonly included: number;
  readonly refusedAt: number;
  readonly message: string;
}

/** GET /plan/usage: the plan and this month's usage. */
interface PlanUsage {
  readonly accountId: number;
  readonly plan: {
    readonly name: string;
    readonly label: string;
    readonly description: string | null;
    readonly price: string | null;
  };
  /** "YYYY-MM", UTC. */
  readonly period: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly ciMinutes: {
    readonly used: number;
    readonly included: number | null;
    readonly refusedAt: number | null;
  };
  readonly storage: {
    readonly bytes: number;
    readonly included: number | null;
    readonly refusedAt: number | null;
  };
  /** How many it owns, and the most its plan allows: a create past that is refused, with no grace. */
  readonly repositories: {
    readonly count: number;
    readonly included: number | null;
  };
  readonly agents: {
    readonly count: number;
    readonly included: number | null;
  };
  readonly warnings: readonly PlanWarning[];
  /** Administrators only: the engine minutes this account's pushes used; null to others. */
  readonly engineMinutes: number | null;
  /** Administrators only: the plan set for this account; null to others or the default. */
  readonly assignment: {
    readonly plan: string;
    readonly source: string | null;
    readonly reason: string | null;
    readonly changedAt: number | null;
  } | null;
}

/**
 * Why nothing of an account's starts on githost's machines now, as one reader may know it:
 * `minutes`, its plan's for the month, which CI uses too, or `cost`, the most its machines may cost.
 */
interface MachineLimit {
  readonly kind: "minutes" | "cost";
  /** Whose limit it is: the person's or organization's, an agent's owner. */
  readonly accountId: number;
  readonly account: string;
  readonly setBy: PlanLimitSetBy;
  /** When the month turns and it lifts by itself, ms; null: only raising it does, as at $0. */
  readonly until: number | null;
  /** Whether this reader may raise it. */
  readonly mayRaise: boolean;
  /** Where they raise it; null where they can't. */
  readonly page: string | null;
  /** What was used and the most there may be, in minutes or dollars; null for who may not see them. */
  readonly spent: { readonly used: number; readonly most: number } | null;
}

/** GET /machines/limit. */
interface MachineLimitNow {
  readonly limit: MachineLimit | null;
}

/** GET /billing: what the billing page shows. */
interface BillingView {
  readonly plan: string;
  readonly plans: readonly {
    readonly name: string;
    readonly label: string;
    readonly price: string | null;
    readonly description: string | null;
    /** What it includes, so an offer says what the money buys. */
    readonly limits: PlanConfig.PlanLimits;
    readonly purchasable: boolean;
  }[];
  readonly hasCustomer: boolean;
  readonly subscription: {
    readonly status: string;
    readonly plan: string | null;
    readonly cancelAtPeriodEnd: boolean;
    readonly currentPeriodEnd: number | null;
  } | null;
  readonly paymentFailedAt: number | null;
}

/** POST /billing/checkout. */
interface BillingCheckoutBody {
  readonly plan: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
}

/** POST /billing/portal. */
interface BillingPortalBody {
  readonly returnUrl: string;
}

/** POST /billing/checkout's and /billing/portal's answer: where to send the browser. */
interface BillingRedirect {
  readonly url: string;
}

/**
 * POST /billing/stripe: a verified event, by pointer: enough to find and check it, nothing to
 * trust. The billing actor re-reads the subscription from Stripe.
 */
interface BillingEventPointer {
  readonly id: string;
  readonly type: string;
  /** The customer on the event's object. */
  readonly customer: string | null;
  readonly subscription: string | null;
}

/** POST /billing/stripe's answer. */
type BillingAcceptance =
  | { readonly outcome: "queued" }
  | { readonly outcome: "duplicate" }
  | { readonly outcome: "ignored"; readonly reason: string }
  | { readonly outcome: "refused"; readonly reason: string };

/** GET /notice: the account's current notice; null: none. */
interface NoticeView {
  readonly notice: {
    readonly key: string;
    readonly title: string;
    readonly url: string | null;
    readonly at: number;
  } | null;
}

/** GET /notices: the notices, newest first; `next` is the `before` for the next page. */
interface NoticeList {
  readonly notices: readonly {
    readonly key: string;
    readonly title: string;
    readonly url: string | null;
    readonly at: number;
  }[];
  readonly next: number | null;
}

export type {
  PlanAssignment as Assignment,
  PlanChange as Change,
  PlanSet as Set,
  PlanWarning as Warning,
  PlanUsage as Usage,
  MachineLimit,
  MachineLimitNow,
  BillingView,
  BillingCheckoutBody,
  BillingPortalBody,
  BillingRedirect,
  BillingEventPointer,
  BillingAcceptance,
  NoticeView,
  NoticeList,
};
