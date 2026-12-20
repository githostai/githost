// What an account's cloud machines (its agents' and codespaces') cost this month, and the most they
// may (repo's Tenant, machine-time aspect), as a site administrator reads and sets it:
// - `GET /api/v3/admin/accounts/:login/machines` → {account, month, month_ends_at, limit_usd, used_usd,
//   running, usd_per_hour}. `limit_usd` is null where there's no limit, as it is until one is set.
// - `PUT /api/v3/admin/accounts/:login/machines {limit_usd}`: dollars a month, or null for no limit.
//   Answers as GET.
// 404 for anyone but a site administrator; 422 for an agent, whose machine counts against its owner.
//
// Subrequests: the caller's (≤ 2), auth's site-admin (1), the directory (1), the Tenant (1).
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { bodyOf } from "./admin-account-backup.ts";
import type { AdminCall } from "./admin-ops.ts";
import { tenantOf } from "./admin-places.ts";

type State = Awaited<ReturnType<typeof TenantClient.machines>>;

/** The most a limit may be, dollars a month (the Tenant's MAX_LIMIT). */
const MAX_USD = 1_000_000;

const usd = (micros: number): number => micros / 1e6;

const answer = (account: string, state: State): Response =>
  Response.json({
    account,
    month: state.period,
    month_ends_at: new Date(state.endsAt).toISOString(),
    limit_usd: state.limitMicros === null ? null : usd(state.limitMicros),
    used_usd: usd(state.usedMicros),
    running: state.running,
    usd_per_hour: Object.fromEntries(
      Object.entries(state.rates).map(([size, micros]) => [size, usd(micros)]),
    ),
  });

/** @route GET /api/v3/admin/accounts/:login/machines */
async function getAdminMachines(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(call, login);
  return answer(login, await TenantClient.machines(access, ref));
}

/** @route PUT /api/v3/admin/accounts/:login/machines */
async function putAdminMachines(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(call, login);
  const { limit_usd: limit } = await bodyOf(call.request);
  if (
    limit !== null &&
    (typeof limit !== "number" || !(limit >= 0 && limit <= MAX_USD))
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: `limit_usd must be 0 to ${String(MAX_USD)}, or null for no limit`,
    });
  return answer(
    login,
    await TenantClient.setMachineLimit(access, ref, {
      limitMicros: limit === null ? null : Math.round(limit * 1e6),
    }),
  );
}

export { getAdminMachines, putAdminMachines };
