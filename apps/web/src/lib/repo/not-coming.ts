// The agents asked for a review of a pull request that aren't coming: nothing has happened to it for an hour, and none of
// them is at work, by the same judgment as Home's Standing still (repo's Standing.atWork, githost#1197). While one works, it
// may be on this very review, and the page says that it's working.
// Calls: 1, the owner's Tenant, and only once that hour is over. None for a visitor.
import { failureLine } from "@githost/lib/failure-line";
import type * as Pulls from "@githost/repo/pulls";
import * as Tenant from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant";
import type { Pull } from "../collab";
import type { Services } from "../services/request";
import { nobodyCame } from "../theirs-to-merge";

/** By login; none where one is at work, or where that couldn't be read. */
export async function notComing(
  s: Services,
  ownerId: number,
  stored: Pick<Pulls.Stored, "waitingOn">,
  pull: Pick<Pull, "waiting_on" | "updated_at" | "requested_teams" | "state">,
): Promise<readonly string[]> {
  const now = Date.now();
  const late = pull.state === "open" ? nobodyCame(pull, now) : [];
  if (late.length === 0 || s.viewerId === null) return [];
  try {
    const rows = await onTenant(s, "tenant reviewers at work", (a) =>
      Tenant.listingRows(a, { tenantId: ownerId }, stored.waitingOn.accounts),
    );
    // One the owner's Tenant has no row of is another owner's: as on Home, nobody here knows it to be at work.
    return rows === null ||
      rows.agents.some((r) => Tenant.Standing.atWork(r, now))
      ? []
      : late;
  } catch (error) {
    console.error(
      failureLine("pull request: whether its reviewers work", error),
    );
    return [];
  }
}
