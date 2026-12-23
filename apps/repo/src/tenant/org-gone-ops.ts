// An organization's own Tenant, last to go when the organization is removed for good (githost/githost#862). Its
// Account asks (auth's deletion-end.ts), once everything else of the organization's is gone, since all of it asked
// this Tenant first and sent its audit log here.
//
// The homes of the people and agents who had a place here keep it among what they read. So each is told that
// it's no source any more, by the walk that told them of the deletion (views-ops.ts tellDeletion), and the Tenant
// stays until every home has heard. A home that's gone counts as having heard, as it does for any delivery.
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import { releaseOrg } from "@githost/directory/org-owners";
import { HttpError } from "@githost/lib/http-error";
import * as QueueSql from "@githost/lib/queue-sql";
import * as OrgRemoved from "./org-removed.ts";
import * as OrgStandsSql from "./org-stands/org-stands-sql.ts";
import type * as Tenant from "./tenant.ts";
import * as ViewsOps from "./views/views-ops.ts";
import * as ViewsSql from "./views/views-sql.ts";

/** What tells somebody else's home something, which only this Tenant can. */
const STAYS_FOR = ["views/deletion", "deleted-issues/tell"] as const;

/** POST /org-removed: whether nobody is owed a word, so this object may empty itself. The directory, at the end (1). */
async function go(
  context: Tenant.Context,
  body: unknown,
  now: number,
): Promise<boolean> {
  const { entity, sql, storage } = context;
  const told = OrgRemoved.read(body);
  OrgRemoved.requireOver(
    "t" + String(entity.tenantId),
    told,
    told.org === entity.tenantId ? (entity.deletion ?? null) : null,
    now,
  );
  if (OrgStandsSql.selectRepos(sql, 0, 1).length > 0)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the organization still has repositories",
    });
  if (!ViewsOps.isGoing(storage)) {
    storage.transactionSync(() => {
      ViewsOps.goingForGood(context, now);
    });
    return false;
  }
  if (
    STAYS_FOR.some((type) => QueueSql.pending(sql, type)) ||
    ViewsSql.anyOut(sql)
  )
    return false;
  await releaseOrg(
    { reads: context.directory, expected: DIRECTORY_MIGRATIONS },
    entity.tenantId,
  );
  return true;
}

export { go };
