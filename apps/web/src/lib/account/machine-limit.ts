// Why nothing of the viewer's starts on githost's machines now (githost#739), for the pages of their codespaces.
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
export async function ownMachineLimit(
  s: Services,
): Promise<LimitSeen | undefined> {
  const me = viewerRef(s);
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("auth machine limit");
      const { limit } = await PlanClient.getMachineLimit(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        me,
      );
      return limit === null
        ? undefined
        : { ...limit, mine: limit.accountId === me.accountId };
    });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    console.warn("machine limit not read:", e.status, e.type ?? "");
    return undefined;
  }
}
