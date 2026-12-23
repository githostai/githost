// What an account's cloud machines cost this month, who used the most, and the limit the account sets
// itself (docs/api/billing.md; repo's Tenant, machine-time aspect), githost's addition:
//
//   GET, PUT /user/machine-time          → the caller's own (a person's)
//   GET, PUT /orgs/:org/machine-time     → an organization's (its owners')
//
// The limit whoever runs this githost sets is an administrator's to change (admin/admin-machines.ts).
// Setting this one takes a person's full credential, never an agent's: it holds what agents may use.
//
// Subrequests beyond the caller's (routes.ts adds CALLER_CALLS): the org (1, an org's), the Tenant (1),
// the account's name and those of the agents it lists, in one directory batch (1).
import { namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";
import { notFound, orgNamed, signedIn } from "@githost/rest/names";
import * as TenantClient from "@githost/repo/tenant";
import { limitOf, limitUsd, monthOf, usd } from "../machine-time.ts";
import { WRITE_METER, bodyOf, depsOf, type RestCall } from "./rest-ops.ts";
import { json } from "./rest-http.ts";

const BOUNDS = { user: 2, org: 3 } as const;

type Most = Awaited<ReturnType<typeof TenantClient.machinesMost>>;

/** The month as the account's own people see it: `limit_usd` is the one they set. */
async function shape(deps: Deps, accountId: number, month: Most) {
  const { accounts, agents } = await namedByIds(deps.directory, [
    accountId,
    ...month.most.flatMap((u) => ("agentId" in u ? [u.agentId] : [])),
  ]);
  const account = accounts.get(accountId);
  if (account === undefined) throw notFound();
  return {
    ...monthOf(account.login, month),
    limit_usd: limitUsd(month.ownLimitMicros),
    site_limit_usd: limitUsd(month.siteLimitMicros),
    most_used: month.most.map((u) =>
      "agentId" in u
        ? {
            type: "agent",
            // Null for one the directory doesn't name.
            name: agents.get(u.agentId)?.login ?? null,
            used_usd: usd(u.micros),
          }
        : "codespace" in u
          ? { type: "codespace", name: u.codespace, used_usd: usd(u.micros) }
          : {
              type: "workflow",
              name: u.name,
              path: u.path,
              // Null for one the account doesn't have now.
              repository: u.repo === null ? null : account.login + "/" + u.repo,
              jobs: u.jobs,
              hours: u.ms / 3_600_000,
              used_usd: usd(u.micros),
            },
    ),
    more: month.more,
  };
}

/** The Tenant of `org`, or the caller's own: a person's, since an agent's machines count against its owner. */
async function tenantOf(
  deps: Deps,
  org: string | undefined,
): Promise<{ readonly tenantId: number }> {
  const viewer = signedIn(deps);
  if (org !== undefined) return { tenantId: (await orgNamed(deps, org)).id };
  if (typeof viewer.ownerId === "number")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "An agent's cloud machines count against its owner's month",
    });
  return { tenantId: viewer.accountId };
}

/**
 * @route GET /api/v3/user/machine-time
 * @route GET /api/v3/orgs/:org/machine-time
 */
async function getMachineTime(call: RestCall, org?: string): Promise<Response> {
  const deps = await depsOf(call);
  const ref = await tenantOf(deps, org);
  const month = await TenantClient.machinesMost(deps.tenant, ref);
  return json(await shape(deps, ref.tenantId, month));
}

/**
 * @route PUT /api/v3/user/machine-time
 * @route PUT /api/v3/orgs/:org/machine-time
 */
async function putMachineTime(call: RestCall, org?: string): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const ref = await tenantOf(deps, org);
  const limit = limitOf(await bodyOf(call.request));
  const month = await TenantClient.setOwnMachineLimit(deps.tenant, ref, limit);
  return json(await shape(deps, ref.tenantId, month));
}

export { BOUNDS, getMachineTime, putMachineTime };
