// Which of an account's agents are at work this moment, for whoever is about to end a key they have: they'd warn those
// first (githost#902). Calls: 1, the account's Tenant, whose rows say how each agent stands.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";

/** The most one read answers. */
const MOST = 100;
const NONE: ReadonlySet<number> = new Set();

/** Those of `ids` at work now, as far as the account's own agents go; none where the reader isn't told, or it can't be read. */
export async function atWork(
  s: Services,
  accountId: number,
  ids: readonly number[],
): Promise<ReadonlySet<number>> {
  const asked = [...new Set(ids)].slice(0, MOST);
  if (asked.length === 0) return NONE;
  const { TenantDomain } = await s.env();
  try {
    const { agents } = await s.withSeal((on) => {
      s.budget.spend("tenant agent rows");
      return Tenant.listingRows(
        { TenantDomain, token: on ?? undefined },
        { tenantId: accountId },
        asked,
      );
    });
    const now = Date.now();
    return new Set(
      agents
        .filter((a) => {
          const { is } = Tenant.Standing.ofRow(a, now);
          return is === "working" || is === "starting";
        })
        .map((a) => a.accountId),
    );
  } catch (error) {
    if (!(error instanceof HttpError && error.status < 500))
      console.error(failureLine("keys: who is at work", error));
    return NONE;
  }
}
