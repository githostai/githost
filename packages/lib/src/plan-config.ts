// Plans: named sets of limits an operator configures
// (docs/selfhost/deploy.md, "Plans and limits").
//
// Off unless the operator sets PLANS. With it unset, nothing in the plan aspect makes a call,
// stores a row or refuses anything. Nothing names a particular host: githost.ai's plans are
// configuration, like anyone else's.
//
// PLANS is JSON:
//   {"default": "free", "grace": 1.1,
//    "plans": {"free": {"label": "Free", "limits": {"ciMinutes": 500, "storage": 1000000000}},
//              "paid": {"label": "Paid", "price": "$10 a month", "stripePrice": "price_…",
//                       "limits": {"ciMinutes": 3000, "storage": 25000000000}}}}
// A plan with "listed": false is the operator's own (no limits, for its dogfood): an administrator
// sets it on an account; pricing never shows or offers it. Limits: `ciMinutes` (CI job minutes a
// calendar month, UTC), `storage` (bytes of live packs), `repositories`, `agents`. A missing limit
// is no limit. A plan's numbers are where warnings start (80% and 100%); what would cost more is
// refused only past the number times `grace` (default 1.1).
//
// auth and repo both read PLANS, through here. Account keeps which plan a payer was given, and the
// agents limit; the payer's Tenant admits and counts against the rest, worked out here from the plan
// Account told it (`account/plan`), so an edited PLANS holds for every account with nothing sent.

type LimitKey = "ciMinutes" | "storage" | "repositories" | "agents";

const LIMIT_KEYS: readonly LimitKey[] = [
  "ciMinutes",
  "storage",
  "repositories",
  "agents",
];

/** A plan's limits; null is no limit. */
type PlanLimits = { readonly [K in LimitKey]: number | null };

interface PlanConfig {
  readonly label: string;
  readonly description: string | null;
  /** false: the operator's own plan, set only by an administrator and never shown or offered. */
  readonly listed: boolean;
  /** What it costs, for people ("$10 a month"); null: no price is shown. */
  readonly price: string | null;
  /** The Stripe price that buys this plan (billing's Checkout). */
  readonly stripePrice: string | null;
  readonly limits: PlanLimits;
}

/** One of the operator's plans as a signed-out visitor sees it (publicPlans). */
interface PublicPlan {
  readonly id: string;
  readonly label: string;
  /** What the operator wrote ("$10 a month"); "Free" for a plan with nothing to buy. */
  readonly price: string | null;
  readonly description: string | null;
  readonly limits: PlanLimits;
}

/** What a payer's Tenant admits against (tenantLimits). */
type TenantLimits =
  | { readonly unlimited: true; readonly plan: string }
  | {
      readonly unlimited: false;
      readonly plan: string;
      /** The plan's name for people ("Free"). */
      readonly label: string;
      /** The payer's login, and its plan page whole: what a refusal and a warning name. */
      readonly account: string;
      readonly page: string;
      /** A refusal starts at limit × grace (PLANS.grace, 1.1 by default). */
      readonly grace: number;
      readonly storageBytes: number;
      readonly repoCount: number;
      /** CI compute, per monthly period. */
      readonly ciSeconds: number;
    };

interface Plans {
  /** The plan an account has until it chooses another. */
  readonly default: string;
  /** How far past a plan's number usage may go before it is refused (1.1: 10% grace). */
  readonly grace: number;
  readonly plans: ReadonlyMap<string, PlanConfig>;
}

const DEFAULT_GRACE = 1.1;

/** What a limit the Tenant needs as a number is when the plan sets none: never reached. */
const NO_LIMIT = Number.MAX_SAFE_INTEGER;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isLimitKey(k: string): k is LimitKey {
  return LIMIT_KEYS.some((key) => key === k);
}

function optionalString(
  v: unknown,
  name: string,
  field: string,
): string | null {
  if (v === undefined) return null;
  if (typeof v !== "string")
    throw new Error("plan " + name + ": " + field + " must be a string");
  return v;
}

function parsePlan(name: string, v: unknown): PlanConfig {
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name))
    throw new Error(
      "plan name " +
        JSON.stringify(name) +
        ": lowercase letters, digits, - and _",
    );
  if (!isRecord(v)) throw new Error("plan " + name + " must be an object");
  if (typeof v["label"] !== "string" || v["label"] === "")
    throw new Error("plan " + name + ": label is required");
  const listed = v["listed"] ?? true;
  if (typeof listed !== "boolean")
    throw new Error("plan " + name + ": listed must be true or false");
  const raw = v["limits"] ?? {};
  if (!isRecord(raw))
    throw new Error("plan " + name + ": limits must be an object");
  const limits: Record<LimitKey, number | null> = {
    ciMinutes: null,
    storage: null,
    repositories: null,
    agents: null,
  };
  for (const [k, n] of Object.entries(raw)) {
    if (!isLimitKey(k))
      throw new Error(
        "plan " +
          name +
          ": unknown limit " +
          k +
          " (limits: " +
          LIMIT_KEYS.join(", ") +
          ")",
      );
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
      throw new Error(
        "plan " + name + ": limit " + k + " must be a whole number ≥ 0",
      );
    limits[k] = n;
  }
  return {
    label: v["label"],
    description: optionalString(v["description"], name, "description"),
    listed,
    price: optionalString(v["price"], name, "price"),
    stripePrice: optionalString(v["stripePrice"], name, "stripePrice"),
    limits,
  };
}

/** Parse PLANS: the plans, or undefined when it's unset or blank. Throws, saying why, when malformed. */
function parsePlans(raw: string): Plans | undefined {
  if (raw.trim() === "") return undefined;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error("PLANS is not JSON");
  }
  if (!isRecord(v)) throw new Error("PLANS must be an object");
  const rawPlans = v["plans"];
  if (!isRecord(rawPlans))
    throw new Error("PLANS.plans must be an object of plans by name");
  const plans = new Map<string, PlanConfig>();
  for (const [name, plan] of Object.entries(rawPlans))
    plans.set(name, parsePlan(name, plan));
  if (plans.size === 0) throw new Error("PLANS.plans names no plan");
  const fallback = v["default"];
  if (typeof fallback !== "string" || !plans.has(fallback))
    throw new Error(
      "PLANS.default must name one of the plans (" +
        [...plans.keys()].join(", ") +
        ")",
    );
  if (plans.get(fallback)?.listed === false)
    throw new Error(
      "plan " +
        fallback +
        ": the default plan is every new account's, so it must be listed",
    );
  const grace = v["grace"] ?? DEFAULT_GRACE;
  if (typeof grace !== "number" || !(grace >= 1 && grace <= 10))
    throw new Error("PLANS.grace must be a number from 1 (no grace) to 10");
  return { default: fallback, grace, plans };
}

let cached: { readonly raw: string; readonly plans: Plans | undefined } | null =
  null;

/**
 * The configured plans, or undefined when plans are off. A malformed PLANS throws on every request
 * that reads it: an operator who meant to set limits must not get none silently.
 */
function plansOf(env: { readonly PLANS: string }): Plans | undefined {
  if (cached !== null && cached.raw === env.PLANS) return cached.plans;
  const plans = parsePlans(env.PLANS);
  cached = { raw: env.PLANS, plans };
  return plans;
}

/** The plan a Stripe price buys, or undefined. */
function planByPrice(plans: Plans, priceId: string): string | undefined {
  for (const [name, plan] of plans.plans)
    if (plan.stripePrice === priceId) return name;
  return undefined;
}

/**
 * The plans as a signed-out visitor sees them, in the operator's order, never their Stripe ids;
 * null when plans are off. An unlisted plan is the operator's own, never shown. No subrequest.
 */
function publicPlans(env: { readonly PLANS: string }): PublicPlan[] | null {
  const plans = plansOf(env);
  if (plans === undefined) return null;
  const out: PublicPlan[] = [];
  for (const [id, plan] of plans.plans) {
    if (!plan.listed) continue;
    const written = plan.price?.trim() ?? "";
    const price =
      written !== ""
        ? written
        : plan.stripePrice !== null && plan.stripePrice !== ""
          ? null
          : "Free";
    out.push({
      id,
      label: plan.label,
      price,
      description: plan.description === "" ? null : plan.description,
      limits: plan.limits,
    });
  }
  return out;
}

/** Bytes for people: "920 MB", "1.2 GB" (decimal units, as the plans are written). */
function formatBytes(n: number): string {
  if (n < 1e6) return String(Math.ceil(n / 1e3)) + " kB";
  if (n < 1e9)
    return (n / 1e6).toFixed(n < 1e7 ? 1 : 0).replace(/\.0$/, "") + " MB";
  return (n / 1e9).toFixed(n < 1e10 ? 2 : 1).replace(/\.?0+$/, "") + " GB";
}

/** Where usage of a plan's `limit` is refused: the limit times the grace factor, rounded down. */
function refusedAt(limit: number, grace: number): number {
  return Math.floor(limit * grace);
}

/** The plan a payer has: the one it was given if it's still configured, else the default. */
function currentPlan(
  plans: Plans,
  assigned: string | null,
): { readonly name: string; readonly plan: PlanConfig } {
  const own = assigned === null ? undefined : plans.plans.get(assigned);
  if (assigned !== null && own !== undefined)
    return { name: assigned, plan: own };
  const fallback = plans.plans.get(plans.default);
  if (fallback === undefined)
    throw new Error("PLANS: the default plan " + plans.default + " is gone");
  return { name: plans.default, plan: fallback };
}

/** The payer's plan page, on this instance: a person's or an organization's. */
function planPage(payer: {
  readonly login: string;
  readonly organization: boolean;
}): string {
  return payer.organization
    ? "/orgs/" + encodeURIComponent(payer.login) + "/settings/billing"
    : "/settings/billing";
}

/** The payer's plan page, whole: where a refusal or a warning sends whoever reads it. */
function planUrl(payer: {
  readonly login: string;
  readonly organization: boolean;
  readonly origin: string;
}): string {
  return payer.origin.replace(/\/+$/, "") + planPage(payer);
}

/**
 * What the payer's Tenant admits against, given the plan it was `assigned` (null: none, so the
 * default): `unlimited` when the plan limits none of what the Tenant counts, else each limit, a
 * missing one never reached, with what its refusals and warnings name: the plan's label, the
 * payer's login and its plan page.
 */
function tenantLimits(
  plans: Plans,
  assigned: string | null,
  payer: {
    readonly login: string;
    readonly organization: boolean;
    readonly origin: string;
  },
): TenantLimits {
  const { name, plan } = currentPlan(plans, assigned);
  const { ciMinutes, storage, repositories } = plan.limits;
  if (ciMinutes === null && storage === null && repositories === null)
    return { unlimited: true, plan: name };
  return {
    unlimited: false,
    plan: name,
    label: plan.label,
    account: payer.login,
    page: planUrl(payer),
    grace: plans.grace,
    storageBytes: storage ?? NO_LIMIT,
    repoCount: repositories ?? NO_LIMIT,
    ciSeconds: ciMinutes === null ? NO_LIMIT : ciMinutes * 60,
  };
}

export type {
  LimitKey,
  PlanConfig,
  PlanLimits,
  Plans,
  PublicPlan,
  TenantLimits,
};
export {
  DEFAULT_GRACE,
  LIMIT_KEYS,
  NO_LIMIT,
  currentPlan,
  formatBytes,
  parsePlans,
  planByPrice,
  planPage,
  planUrl,
  plansOf,
  publicPlans,
  refusedAt,
  tenantLimits,
};
