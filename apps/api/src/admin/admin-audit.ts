// An owner's audit log, for the instance's backup and the restore of one (githost/githost#197;
// scripts/backup-audit.ts):
//
//   GET  /api/admin/accounts/:login/audit?after=&through= → {entries, named, next, through}: oldest first
//   GET  /api/admin/accounts/:login/audit/names?after=    → {names, named, next}: the names it kept
//   POST /api/admin/accounts/:login/audit {top, entries, names, named} → {restored, left}
//
// The reads are a site administrator's and the instance's backup's (instance-export.ts), the write the
// instance's own restore's alone (instance-restore.ts). The owner's Tenant does the rest (repo's
// audit-backup-ops.ts).
//
// Each page is digested (rest/export-ops.ts), so what a backup keeps rests on what arrived.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the directory (1), the Tenant (1).
import { HttpError } from "@githost/lib/http-error";
import { INSTANCE_RESTORE } from "@githost/lib/restore-run";
import * as TenantClient from "@githost/repo/tenant";
import { digested } from "../rest/export-ops.ts";
import { bodyOf } from "./admin-account-backup.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";
import { restoreCaller } from "./admin-settings.ts";
import { tenantOf } from "./admin-statuses.ts";

/** A page's cursor: a seq, below zero for an entry a restore put back; null when absent. */
function seqOf(url: URL, name: string): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null) return null;
  if (!/^-?\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: name + " must be the page before's",
    });
  return Number(raw);
}

/** @route GET /api/admin/accounts/:login/audit */
async function getAdminAudit(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(
    call,
    await siteAdmin(call),
    login,
    "admin",
    "audit entries",
  );
  const url = new URL(call.request.url);
  return digested(
    Response.json(
      await TenantClient.backupAudit(access, ref, {
        after: seqOf(url, "after"),
        through: seqOf(url, "through"),
      }),
    ),
  );
}

/** @route GET /api/admin/accounts/:login/audit/names */
async function getAdminAuditNames(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(
    call,
    await siteAdmin(call),
    login,
    "admin",
    "audit entries",
  );
  const after = seqOf(new URL(call.request.url), "after") ?? 0;
  return digested(
    Response.json(await TenantClient.backupAuditNames(access, ref, after)),
  );
}

/** @route POST /api/admin/accounts/:login/audit */
async function postAdminAudit(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(
    call,
    await restoreCaller(call),
    login,
    INSTANCE_RESTORE,
    "audit entries",
  );
  return Response.json(
    await TenantClient.restoreAudit(access, ref, await bodyOf(call.request)),
  );
}

export { getAdminAudit, getAdminAuditNames, postAdminAudit };
