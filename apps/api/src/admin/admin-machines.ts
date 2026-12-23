// What an account's cloud machines (its agents', codespaces' and workflow jobs') cost this month, and the most they
// may (repo's Tenant, machine-time aspect), as a site administrator reads and sets it:
// - `GET /api/admin/accounts/:login/machines` → {account, month, month_ends_at, limit_usd,
//   own_limit_usd, used_usd, running, usd_per_hour}. `limit_usd` is null where there's no limit, as it is
//   until one is set; `own_limit_usd` is the account's own (rest/machine-time-ops.ts). The lower holds.
// - `PUT /api/admin/accounts/:login/machines {limit_usd}`: dollars a month, or null for no limit.
//   Answers as GET.
// 404 for anyone but a site administrator; 422 for an agent, whose machine counts against its owner.
//
// Subrequests: the caller's (≤ 2), auth's site-admin (1), the directory (1), the Tenant (1).
import * as TenantClient from "@githost/repo/tenant";
import { limitOf, limitUsd, monthOf } from "../machine-time.ts";
import { bodyOf } from "./admin-account.ts";
import type { AdminCall } from "./admin-ops.ts";
import { tenantOf } from "./admin-places.ts";

type State = Awaited<ReturnType<typeof TenantClient.setMachineLimit>>;

const answer = (account: string, state: State): Response =>
  Response.json({
    ...monthOf(account, state),
    limit_usd: limitUsd(state.siteLimitMicros),
    own_limit_usd: limitUsd(state.ownLimitMicros),
  });

/** @route GET /api/admin/accounts/:login/machines */
async function getAdminMachines(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(call, login);
  return answer(login, await TenantClient.machines(access, ref));
}

/** @route PUT /api/admin/accounts/:login/machines */
async function putAdminMachines(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(call, login);
  const limit = limitOf(await bodyOf(call.request));
  return answer(login, await TenantClient.setMachineLimit(access, ref, limit));
}

export { getAdminMachines, putAdminMachines };
