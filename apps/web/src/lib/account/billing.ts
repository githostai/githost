// Plans and billing on auth's plan client, with the viewer's seal: an account's plan and this
// month's usage, its subscription, and the Stripe Checkout or portal to send the browser to.
// Whether the host has plans or
// billing at all is the sign-in info's (plans null: none; billing false: none), which the
// request reads once. auth decides who may read what: an account's own person, an agent's
// person owner (an agent reads its owner's plan), an organization's owners; others get a 404.
//
// Bounds, in subrequests: switches 1, shared with the header (signInInfo); planOf 1 (auth's plan
// usage), or 2 for an agent (then the directory's name for its owner); machineTimeOf 2; workflowUseOf 1; setMachineLimit 1; billingOf 1;
// billingRedirect 1.

import { failureLine } from "@githost/lib/failure-line";
import * as PlanClient from "@githost/auth/plan-client";
import type * as Plan from "@githost/auth/plan";
import { accountsByIds, namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { BillingView } from "../api";
import type { BILLING_ACTIONS, PlanJson } from "../billing";
import { formText } from "../form";
import { usdDown, usdExact } from "../money";
import type { Services } from "../services/request";
import { dollars } from "./start";

/**
 * Whether this host has plans, billing, and machines of its own that agents run on; off when auth
 * can't say. Either plans or machines gives an account its Billing page (Usage, where there are no plans).
 */
export async function switches(
  s: Services,
): Promise<{ plans: boolean; billing: boolean; machines: boolean }> {
  try {
    const info = await s.signInInfo();
    return {
      plans: info.plans !== null,
      billing: info.billing,
      machines: info.machines,
    };
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return { plans: false, billing: false, machines: false };
    throw e;
  }
}

/**
 * What used some of the month: an agent by its login (null once the directory doesn't name it), a codespace,
 * or a workflow, whose repository is null once the account doesn't have it.
 */
export type MachineUse = { readonly micros: number } & (
  | { readonly kind: "agent"; readonly login: string | null }
  | { readonly kind: "codespace"; readonly name: string }
  | {
      readonly kind: "workflow";
      readonly name: string;
      readonly file: string;
      readonly repo: string | null;
      readonly jobs: number;
      readonly ms: number;
    }
);

/** The month of cloud machines, as MachineTime shows it. */
export interface MachineTimeView extends Tenant.MachineTime.State {
  readonly most: readonly MachineUse[];
  readonly more: boolean;
}

const tenantAccess = async (s: Services, on: string | null) => ({
  TenantDomain: (await s.env()).TenantDomain,
  token: on ?? undefined,
});

/**
 * What `accountId`'s cloud machines took this month, who used the most of it, and its limits (repo's
 * machine-time, 1 call, and the agents' names, 1); null to anyone but the account's person or the
 * organization's owners.
 */
export async function machineTimeOf(
  s: Services,
  accountId: number,
): Promise<MachineTimeView | null> {
  let month: Tenant.MachineTime.Most;
  try {
    month = await s.withSeal(async (on) => {
      s.budget.spend("tenant machine time");
      return Tenant.machinesMost(await tenantAccess(s, on), {
        tenantId: accountId,
      });
    });
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
  const ids = month.most.flatMap((u) => ("agentId" in u ? [u.agentId] : []));
  const named = month.most.some((u) => "path" in u) ? [...ids, accountId] : ids;
  if (named.length > 0) s.budget.spend("directory names by id");
  const { accounts, agents } = await namedByIds(await s.directory(), named);
  const login = accounts.get(accountId)?.login;
  return {
    ...month,
    most: month.most.map((u) =>
      "agentId" in u
        ? {
            kind: "agent",
            login: agents.get(u.agentId)?.login ?? null,
            micros: u.micros,
          }
        : "codespace" in u
          ? { kind: "codespace", name: u.codespace, micros: u.micros }
          : {
              kind: "workflow",
              name: u.name,
              file: u.path.slice(u.path.lastIndexOf("/") + 1),
              repo:
                u.repo === null || login === undefined
                  ? null
                  : login + "/" + u.repo,
              jobs: u.jobs,
              ms: u.ms,
              micros: u.micros,
            },
    ),
  };
}

/**
 * What the workflow `path` of repository `repoId` used of `accountId`'s month on cloud machines (1 call);
 * null when it used none, to anyone who may not see what the account spends, and when the account doesn't
 * answer: the page is about the runs, and opens without it.
 */
export async function workflowUseOf(
  s: Services,
  accountId: number,
  workflow: { readonly repoId: number; readonly path: string },
): Promise<Tenant.MachineTime.WorkflowUse | null> {
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("tenant workflow machine time");
      return Tenant.machinesWorkflow(
        await tenantAccess(s, on),
        { tenantId: accountId },
        workflow,
      );
    });
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) throw e;
    if (!(e instanceof HttpError && (e.status === 403 || e.status === 404)))
      console.error(
        failureLine(`a workflow's use of the month ${String(accountId)}`, e),
      );
    return null;
  }
}

/** The most a limit may be, dollars a month (the Tenant's MAX_LIMIT). */
const MAX_LIMIT_USD = 1_000_000;

/**
 * MachineTime's form: the limit the account's own people set, in dollars, empty for none (1 call). What
 * the page says of it: `done`, with what's used where that's near it or past it, or `failed` for a sum it can't read or a person who may not.
 */
export async function setMachineLimit(
  s: Services,
  accountId: number,
  form: FormData,
): Promise<{ readonly done: string } | { readonly failed: string }> {
  const raw = formText(form, "limit").trim();
  const usd = raw === "" ? null : dollars(raw.replaceAll(",", ""));
  if (usd !== null && !(usd <= MAX_LIMIT_USD))
    return {
      failed:
        "A monthly limit is dollars and cents, such as 50 or 12.50, at most $1,000,000. Nothing changed.",
    };
  let used: number;
  try {
    const month = await s.withSeal(async (on) => {
      s.budget.spend("tenant machine limit");
      return Tenant.setOwnMachineLimit(
        await tenantAccess(s, on),
        { tenantId: accountId },
        { limitMicros: usd === null ? null : Math.round(usd * 1e6) },
      );
    });
    used = month.usedMicros / 1e6;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return { failed: `${e.message}.` };
  }
  return {
    done:
      usd === null
        ? "The monthly limit is removed."
        : `The monthly limit is ${usdExact(usd)}.${used > 0 && used >= usd * 0.8 ? ` ${usdDown(used)} is used already this month.` : ""}`,
  };
}

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * `accountId`'s plan and this month's usage, as PlanUsage shows it; null when auth refuses.
 * `payer` is whose plan it is, by login, when the caller knows it (an org's page, a person's
 * own); an agent reads its owner's, named through the directory.
 */
export async function planOf(
  s: Services,
  accountId: number,
  payer: string | null,
): Promise<PlanJson | null> {
  let u: Plan.Usage;
  try {
    u = await s.withSeal(async (on) => {
      s.budget.spend("auth plan usage");
      return PlanClient.getPlanUsage(await accountAccess(s, on), { accountId });
    });
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
  let account = payer;
  if (account === null || u.accountId !== accountId) {
    s.budget.spend("directory accounts by id");
    const found = await accountsByIds(await s.directory(), [u.accountId]);
    account = found.get(u.accountId)?.login ?? "";
  }
  return {
    account,
    plan: u.plan,
    period: {
      name: u.period,
      start: iso(u.periodStart),
      end: iso(u.periodEnd),
    },
    ci_minutes: {
      used: u.ciMinutes.used,
      included: u.ciMinutes.included,
      refused_at: u.ciMinutes.refusedAt,
    },
    storage: {
      used_bytes: u.storage.bytes,
      included_bytes: u.storage.included,
      refused_at_bytes: u.storage.refusedAt,
    },
    repositories: u.repositories,
    agents: u.agents,
    warnings: u.warnings.map((w) => ({
      code: w.code,
      level: w.level,
      message: w.message,
    })),
  };
}

/** `accountId`'s subscription and the plans it may buy; null when auth refuses. */
export async function billingOf(
  s: Services,
  accountId: number,
): Promise<BillingView | null> {
  try {
    const b = await s.withSeal(async (on) => {
      s.budget.spend("auth billing");
      return PlanClient.getBilling(await accountAccess(s, on), { accountId });
    });
    return {
      plan: b.plan,
      plans: b.plans.map((p) => ({ ...p })),
      hasCustomer: b.hasCustomer,
      subscription: b.subscription === null ? null : { ...b.subscription },
      paymentFailedAt: b.paymentFailedAt,
    };
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
}

/**
 * Where to send the browser for a billing form: Stripe Checkout for the plan the form names, or
 * the customer portal. Stripe returns to `here` (`?checkout=done|canceled` after a checkout).
 * auth's refusals (409: already subscribed, or no portal before a first checkout; 422: no price;
 * 502: Stripe) are thrown for the page to say.
 */
export async function billingRedirect(
  s: Services,
  accountId: number,
  action: (typeof BILLING_ACTIONS)[number],
  form: FormData,
  here: string,
): Promise<string> {
  const back = new URL(here, (await s.env()).PUBLIC_ORIGIN);
  const to = (checkout: string): string => {
    const u = new URL(back);
    u.searchParams.set("checkout", checkout);
    return u.href;
  };
  const portal = (): Promise<Plan.BillingRedirect> =>
    s.withSeal(async (on) => {
      s.budget.spend("auth billing portal");
      return PlanClient.openBillingPortal(
        await accountAccess(s, on),
        { accountId },
        { returnUrl: back.href },
      );
    });
  if (action === "billing-portal") return (await portal()).url;
  // A 409 (already subscribed) or 422 (no price) comes back to the page in auth's words.
  return (
    await s.withSeal(async (on) => {
      s.budget.spend("auth billing checkout");
      return PlanClient.startCheckout(
        await accountAccess(s, on),
        { accountId },
        {
          plan: formText(form, "plan"),
          successUrl: to("done"),
          cancelUrl: to("canceled"),
        },
      );
    })
  ).url;
}
