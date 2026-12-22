// Why nothing of an account's starts on githost's machines now (githost#739), for the pages of the viewer's own
// codespaces and of an agent that waits for it.
// Bounds, in subrequests: 1.
import * as PlanClient from "@githost/auth/plan-client";
import { HttpError } from "@githost/lib/http-error";
import type { LimitSeen } from "../limit-words";
import type { Services } from "../services/request";
import { viewerRef } from "./read";

/**
 * The viewer's own limit, where it's reached. A read that fails says none: the page is for their codespaces, and a
 * start past the limit is refused with the same reason.
 */
export const ownMachineLimit = (s: Services): Promise<LimitSeen | undefined> =>
  machineLimitOf(s, viewerRef(s));

/** The limit an account is past: a person's own, or the one an agent's owner is past. None where the read fails. */
export async function machineLimitOf(
  s: Services,
  ref: { readonly accountId: number },
): Promise<LimitSeen | undefined> {
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("auth machine limit");
      const { limit } = await PlanClient.getMachineLimit(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        ref,
      );
      return limit === null
        ? undefined
        : { ...limit, mine: limit.accountId === s.viewerId };
    });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    console.warn("machine limit not read:", e.status, e.type ?? "");
    return undefined;
  }
}
