// What someone set for an account, put back from a backup (githost/githost#197):
//
//   POST /api/admin/accounts/:login/settings {limits, issueTypes}
//
// `limits` and `issueTypes` are the account's line of accounts.jsonl, as GET /api/admin/accounts/:name
// answers it (admin-account-backup.ts): an organization's issue types, and the limits a site
// administrator set. The instance's own restore alone: a person's token, a site administrator's
// included, changes each where it's changed (an organization's owner its types; the caps in a session
// the administrator signed in to).
//
// Subrequests: the caller's (CALLER_CALLS), the directory (1), the Account when a cap was set (≤1),
// the Tenant (1).
import type * as Caps from "@githost/auth/caps";
import * as CapsClient from "@githost/auth/caps-client";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { INSTANCE_RESTORE } from "@githost/lib/restore-run";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import { accountAccess, bodyOf, idOf } from "./admin-account-backup.ts";
import { siteAdmin, type AdminCall, type AdminWho } from "./admin-ops.ts";
import { isRestoreCaller } from "./instance-restore.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Only the instance's own restore: 403 for anyone else, a site administrator's token included. */
async function restoreCaller(call: AdminCall): Promise<AdminWho> {
  const who = await siteAdmin(call);
  if (!isRestoreCaller(who.caller))
    throw new HttpError({
      status: 403,
      type: "restore-only",
      message:
        "Only the instance's own restore puts back what a backup has: POST /api/admin/restore",
    });
  return who;
}

/** The caps a backup has: auth checks each name and number (422). */
function capsOf(v: unknown): Caps.Set["caps"] {
  if (!isRecord(v)) return invalid("limits.caps must be an object");
  for (const [name, cap] of Object.entries(v))
    if (typeof cap !== "number")
      invalid(`limits.caps.${name} must be a whole number`);
  return v;
}

/** @route POST /api/admin/accounts/:login/settings */
async function postAdminSettings(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller, req } = await restoreCaller(call);
  const { limits, issueTypes } = await bodyOf(call.request);
  if (!isRecord(limits))
    return invalid("limits: {caps, jobs, sessions, machineMicros}");
  const { caps: saved, ...here } = limits;
  const caps = capsOf(saved);
  const accountId = await idOf(call, login);
  if (isAgentId(accountId))
    return invalid("an agent's limits are its owner's, and it has no others");
  if (Object.keys(caps).length > 0)
    await CapsClient.setCaps(
      accountAccess(call, caller),
      { accountId },
      { caps, reason: "Restored from a backup" },
    );
  // Its Tenant checks the rest, and puts it back in one transaction.
  await TenantClient.restoreSettings(
    {
      TenantDomain: call.env.TenantDomain,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose: INSTANCE_RESTORE,
          acting: { kind: "for", id: caller.principal.id },
          rid: req.rid,
        },
        req.now,
      ),
    },
    { tenantId: accountId },
    { issueTypes: issueTypes ?? null, limits: here },
  );
  return new Response(null, { status: 204 });
}

/**
 * @route PUT /api/admin/accounts/:login/ended
 *
 * {endedAt: ISO | null}: when a restored agent's access last ended where it was backed up (GET
 * /api/admin/accounts/:name's `endedAt`), set at its home once its grants are back, in place of any end the
 * restore's own steps made there. The instance's own restore alone, since an earlier end gives back what
 * was given between the two: nobody else moves it.
 */
async function putAdminAgentEnd(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller, req } = await restoreCaller(call);
  const { endedAt } = await bodyOf(call.request);
  const ms =
    endedAt === null
      ? null
      : typeof endedAt === "string"
        ? Date.parse(endedAt)
        : Number.NaN;
  if (ms !== null && !(ms > 0))
    return invalid("endedAt: null or an ISO 8601 time");
  const slash = login.indexOf("/");
  if (slash <= 0) return invalid("an agent, as owner/name");
  const [accountId, homeId] = await Promise.all([
    idOf(call, login),
    idOf(call, login.slice(0, slash)),
  ]);
  if (!isAgentId(accountId)) return invalid("an agent, as owner/name");
  await TenantClient.restoreAgentEnd(
    {
      TenantDomain: call.env.TenantDomain,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose: INSTANCE_RESTORE,
          acting: { kind: "for", id: caller.principal.id },
          rid: req.rid,
        },
        req.now,
      ),
    },
    { tenantId: homeId },
    accountId,
    ms,
  );
  return new Response(null, { status: 204 });
}

export { postAdminSettings, putAdminAgentEnd, restoreCaller };
