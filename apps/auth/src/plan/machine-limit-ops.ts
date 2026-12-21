// Why nothing of an account's starts on githost's machines now, for the page of what waits: a codespace
// asleep, or an agent. Nothing is kept of it: its Tenant is asked, so it's gone the moment the limit lifts.
import { HttpError } from "@githost/lib/http-error";
import type { MachineTime } from "@githost/repo/tenant";
import * as TenantClient from "@githost/repo/tenant";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as SessionOps from "../session/session-ops.ts";
import { signService } from "../sign.ts";
import type * as Plan from "./plan.ts";

/** Why nothing of `payerId`'s starts now, as its Tenant judges it (1 call); null: something may. */
async function refusedNow(
  context: Account.Context,
  payerId: number,
  rid: string,
): Promise<MachineTime.Refused | null> {
  const { env } = context;
  const { refused } = await TenantClient.machines(
    {
      TenantDomain: env.TenantDomain,
      token: await signService({
        keys: env.SERVICE_KEYS,
        purpose: "usage",
        aud: ["repo"],
        acting: { for: payerId },
        rid,
      }),
    },
    { tenantId: payerId },
  );
  return refused;
}

/**
 * 403 `over-limit`, with which limit, when `payerId` is past one for the month: its plan's minutes, or
 * what its cloud machines may cost (1 call).
 */
async function requireRoom(
  context: Account.Context,
  payerId: number,
  rid: string,
): Promise<void> {
  const refused = await refusedNow(context, payerId, rid);
  if (refused !== null)
    throw new HttpError({
      status: 403,
      type: "over-limit",
      message: refused.message,
      planLimit: refused.limit,
    });
}

/**
 * Whether the caller may raise it: the person themselves, or an owner of the organization whose agent this
 * is. 404 for one who may not know of it at all.
 */
async function mayRaise(access: Account.ContextAccess): Promise<boolean> {
  const { entity } = access.context;
  if (entity.type === "User" && AccountOps.isSelf(access)) return true;
  if (
    entity.type === "Bot" &&
    (AccountOps.isPersonOwner(access) || (await AccountOps.isOrgOwner(access)))
  )
    return true;
  if (await SessionOps.isReader(access)) return false;
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "Not Found",
  });
}

/** GET /machines/limit. */
async function now(
  asked: Account.ContextAccess,
): Promise<Plan.MachineLimitNow> {
  // What the caller is in the organization is asked once, though two rules turn on it.
  const access = { ...asked, asked: asked.asked ?? new Map() };
  const { entity } = access.context;
  const raises = await mayRaise(access);
  const payerId = entity.type === "Bot" ? entity.ownerId : entity.accountId;
  const refused = await refusedNow(access.context, payerId, access.rid);
  if (refused === null) return { limit: null };
  const { limit } = refused;
  return {
    limit: {
      kind: limit.code === "machine_time_limit" ? "cost" : "minutes",
      accountId: payerId,
      account: limit.account,
      setBy: limit.setBy,
      until: limit.until,
      mayRaise: raises && limit.page !== null,
      page: raises ? limit.page : null,
      spent: raises ? { used: limit.used, most: limit.refusedAt } : null,
    },
  };
}

export { now, requireRoom };
