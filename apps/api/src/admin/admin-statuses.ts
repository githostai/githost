// An owner's statuses, for the instance's backup and the restore of one (githost/githost#190;
// scripts/backup-statuses.ts):
//
//   GET  /api/admin/accounts/:login/statuses?after= → {statuses, next}: every one, oldest first
//   POST /api/admin/accounts/:login/statuses {statuses} → {restored, unfound: {speakers, repositories}}
//
// The first is a site administrator's and the instance's backup's (instance-export.ts), the second the
// instance's own restore's alone (instance-restore.ts). What an
// agent says is read by those who answer for it and nobody else, so there's no other way to read
// them all. The owner's Tenant does the rest (repo's status-backup-ops.ts).
//
// Each page is digested (rest/export-ops.ts), so what a backup keeps rests on what arrived.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the directory (1), the Tenant (1).
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { INSTANCE_RESTORE } from "@githost/lib/restore-run";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import { digested } from "../rest/export-ops.ts";
import { bodyOf, idOf } from "./admin-account-backup.ts";
import { siteAdmin, type AdminCall, type AdminWho } from "./admin-ops.ts";
import { restoreCaller } from "./admin-settings.ts";

/** The account's Tenant, for `who`, a site administrator or the backup acting for one. */
async function tenantOf(
  call: AdminCall,
  { caller, req }: AdminWho,
  login: string,
  purpose: "admin" | typeof INSTANCE_RESTORE,
  /** What's kept with an agent's owner and not the agent, for the refusal: "statuses". */
  what = "statuses",
) {
  const tenantId = await idOf(call, login);
  if (isAgentId(tenantId))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "an agent's " + what + " are kept with its owner's",
    });
  return {
    ref: { tenantId },
    access: {
      TenantDomain: call.env.TenantDomain,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose,
          acting: { kind: "for", id: caller.principal.id },
          rid: req.rid,
        },
        req.now,
      ),
    },
  };
}

/** @route GET /api/admin/accounts/:login/statuses */
async function getAdminStatuses(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(
    call,
    await siteAdmin(call),
    login,
    "admin",
  );
  const after = new URL(call.request.url).searchParams.get("after") ?? "0";
  if (!/^\d{1,15}$/.test(after))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "after must be a page's next",
    });
  return digested(
    Response.json(
      await TenantClient.backupStatuses(access, ref, Number(after)),
    ),
  );
}

/** @route POST /api/admin/accounts/:login/statuses */
async function postAdminStatuses(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(
    call,
    await restoreCaller(call),
    login,
    INSTANCE_RESTORE,
  );
  return Response.json(
    await TenantClient.restoreStatuses(access, ref, await bodyOf(call.request)),
  );
}

export { getAdminStatuses, postAdminStatuses, tenantOf };
