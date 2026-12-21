// What a month of cloud machines is in the API's words, for an administrator (admin/admin-machines.ts)
// and for the account's own people (rest/machine-time-ops.ts): dollars, and the limit each sets.
import { HttpError } from "@githost/lib/http-error";
import type * as Tenant from "@githost/repo/tenant";

/** The most a limit may be, dollars a month (the Tenant's MAX_LIMIT). */
const MAX_USD = 1_000_000;

const usd = (micros: number): number => micros / 1e6;

/** A limit in dollars; null for none. */
const limitUsd = (micros: number | null): number | null =>
  micros === null ? null : usd(micros);

const monthOf = (account: string, state: Tenant.MachineTime.State) => ({
  account,
  month: state.period,
  month_ends_at: new Date(state.endsAt).toISOString(),
  used_usd: usd(state.usedMicros),
  running: state.running,
  usd_per_hour: Object.fromEntries(
    Object.entries(state.rates).map(([size, micros]) => [size, usd(micros)]),
  ),
});

/** `{limit_usd}` as the Tenant takes it, or 422. */
function limitOf({
  limit_usd: limit,
}: Readonly<Record<string, unknown>>): Tenant.MachineTime.LimitSet {
  if (limit === null) return { limitMicros: null };
  if (typeof limit !== "number" || !(limit >= 0 && limit <= MAX_USD))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: `limit_usd must be 0 to ${String(MAX_USD)}, or null for no limit`,
    });
  return { limitMicros: Math.round(limit * 1e6) };
}

export { limitOf, limitUsd, monthOf, usd };
