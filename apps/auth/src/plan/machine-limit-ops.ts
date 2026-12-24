// Why nothing of an account's starts on githost's machines now, for the page of what waits: a codespace
// asleep, or an agent. Nothing is kept of it: its Tenant is asked, so it's gone the moment the limit lifts.
import { failureLine } from "@githost/lib/failure-line";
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

/** `refused` as a 403 `over-limit`, with which limit and its numbers: for whoever may see them. */
const overLimit = (refused: MachineTime.Refused): HttpError =>
  new HttpError({
    status: 403,
    type: "over-limit",
    message: refused.message,
    planLimit: refused.limit,
  });

/**
 * 403 `over-limit` when this person's own account is past a limit for the month: its plan's minutes, or what
 * its cloud machines may cost (1 call).
 */
async function requireRoom(
  context: Account.Context,
  rid: string,
): Promise<void> {
  const refused = await refusedNow(context, context.entity.accountId, rid);
  if (refused !== null) throw overLimit(refused);
}

/** Whether this person's own account is under its limits for the month (1 call). */
const hasRoom = async (
  context: Account.Context,
  rid: string,
): Promise<boolean> =>
  (await refusedNow(context, context.entity.accountId, rid)) === null;

/**
 * As requireRoom, for a machine of this agent's, by its owner's limits, to anyone who may open it (1 call,
 * and past the cost limit 1 more). What the owner's machines may cost is only for whoever may raise it.
 */
async function requireRoomToWake(
  access: Account.ContextAccess,
  ownerId: number,
): Promise<void> {
  const refused = await refusedNow(access.context, ownerId, access.rid);
  if (refused === null) return;
  const { limit } = refused;
  if (limit.code !== "machine_time_limit" || (await mayRaise(access)))
    throw overLimit(refused);
  throw new HttpError({
    status: 403,
    type: "over-limit",
    code: limit.code,
    message:
      limit.account +
      "'s cloud machines have reached their limit for the month, so none starts until " +
      (limit.until === null
        ? ""
        : new Date(limit.until).toLocaleDateString("en-US", {
            timeZone: "UTC",
            month: "long",
            day: "numeric",
          }) + " (UTC), or until ") +
      "the limit is raised",
  });
}

/**
 * Whether the caller is one who may raise it, on a credential that can: the person themselves, or an owner of
 * the organization whose agent this is (1 call).
 */
async function mayRaise(access: Account.ContextAccess): Promise<boolean> {
  const { entity } = access.context;
  if (AccountOps.principalOf(access)?.token !== null) return false;
  if (entity.type === "User") return AccountOps.isSelf(access);
  return (
    entity.type === "Bot" &&
    (AccountOps.isPersonOwner(access) || (await AccountOps.isOrgOwner(access)))
  );
}

/** GET /machines/limit. */
async function now(
  asked: Account.ContextAccess,
): Promise<Plan.MachineLimitNow> {
  // What the caller is in the organization is asked once, though two rules turn on it.
  const access = { ...asked, asked: asked.asked ?? new Map() };
  const { entity } = access.context;
  const raises = await mayRaise(access);
  if (
    !raises &&
    !(entity.type === "User" && AccountOps.isSelf(access)) &&
    !(await SessionOps.isReader(access))
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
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

/** Whether a limit for the month keeps `payerId`'s machines from starting now (1 call). No answer is no limit: its queue asks again. */
async function isReached(
  context: Account.Context,
  payerId: number,
  rid: string,
): Promise<boolean> {
  try {
    return (await refusedNow(context, payerId, rid)) !== null;
  } catch (error) {
    console.error(failureLine(`machine limit of ${String(payerId)}`, error));
    return false;
  }
}

export { hasRoom, isReached, now, requireRoomToWake, requireRoom };
