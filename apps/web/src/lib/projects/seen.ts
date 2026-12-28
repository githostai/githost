// Which private Projects a list shows the viewer (@githost/directory/project-reads ProjectsSeen).

import {
  seenAlone,
  seenAt,
  type ProjectsSeen,
} from "@githost/directory/project-reads";
import * as TenantClient from "@githost/repo/tenant";
import type { Services } from "../services/request";

/**
 * Their own, and by the owner's Tenant's word of them, the owner's: all of them for its owners, for a member
 * those open to members or given to them, and for anyone else those given to them. 1 subrequest; none for a stranger, or for the owner themselves.
 */
export async function seenBy(
  s: Services,
  ownerId: number,
): Promise<ProjectsSeen> {
  const viewerId = s.viewerId ?? undefined;
  if (viewerId === undefined || viewerId === ownerId)
    return seenAlone(viewerId);
  const e = await s.env();
  const word = await s.withSeal((on) => {
    s.budget.spend("tenant project standing");
    return TenantClient.standing(
      { TenantDomain: e.TenantDomain, token: on ?? undefined },
      { tenantId: ownerId },
    );
  });
  return seenAt(viewerId, ownerId, word);
}
