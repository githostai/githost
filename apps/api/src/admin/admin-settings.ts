// What someone set for an account, put back from a backup (githost/githost#197):
//
//   POST /api/admin/accounts/:login/settings {limits, issueTypes, codespaces}
//
// The body is from the account's line of accounts.jsonl, as GET /api/admin/accounts/:name answers it
// (admin-account-backup.ts): the limits a site administrator set, and an organization's issue types and
// who may use codespaces on its private repositories, the people chosen by login. One nobody here goes
// by isn't chosen, and is answered in `notChosen`. The instance's own restore alone: a person's token, a site administrator's
// included, changes each where it's changed (an organization's owner its types; the caps in a session
// the administrator signed in to).
//
// Subrequests: the caller's (CALLER_CALLS), the directory (1, and 1 more for people chosen), the
// Account when a cap was set (≤1), the Tenant (1).
import type * as Caps from "@githost/auth/caps";
import * as CapsClient from "@githost/auth/caps-client";
import {
  accountsByLoginsQuery,
  isAgentId,
  primary,
  repoByNameQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { INSTANCE_RESTORE } from "@githost/lib/restore-run";
import * as TenantClient from "@githost/repo/tenant";
import { chunks } from "@githost/rest/names";
import { serviceClaim } from "../claims/service-claims.ts";
import { accountAccess, bodyOf, idOf } from "./admin-account-backup.ts";
import { siteAdmin, type AdminCall, type AdminWho } from "./admin-ops.ts";
import { isRestoreCaller } from "./instance-restore.ts";
import { json } from "../rest/rest-http.ts";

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

/**
 * Who may use codespaces, with the people chosen by their ids here: the directory's primary, since the
 * restore may have made them a moment ago. The Tenant checks the setting itself.
 */
async function codespacesOf(
  call: AdminCall,
  v: unknown,
): Promise<{
  readonly codespaces: TenantClient.OrgCodespaces.Kept | null;
  readonly notChosen: readonly string[];
}> {
  if (v === null || v === undefined) return { codespaces: null, notChosen: [] };
  const { MAX_CHOSEN, isVisibility } = TenantClient.OrgCodespaces;
  if (!isRecord(v)) return invalid("codespaces: {visibility, chosen}, or null");
  const { visibility, chosen } = v;
  if (
    !isVisibility(visibility) ||
    !Array.isArray(chosen) ||
    chosen.length > MAX_CHOSEN ||
    !chosen.every((l): l is string => typeof l === "string")
  )
    return invalid(
      `codespaces: {visibility, chosen}, at most ${String(MAX_CHOSEN)} logins, or null`,
    );
  const found =
    chosen.length === 0
      ? []
      : (
          await primary(
            call.directory,
            chunks(chosen).map((some) => accountsByLoginsQuery(some)),
          )
        ).flat();
  const ids = new Map(
    found.flatMap((a) =>
      a.type === "User" && a.retired_at === null
        ? [[a.asked, a.id] as const]
        : [],
    ),
  );
  return {
    codespaces: { visibility, chosen: [...new Set(ids.values())] },
    notChosen: chosen.filter((l) => !ids.has(l.toLowerCase())),
  };
}

/** @route POST /api/admin/accounts/:login/settings */
async function postAdminSettings(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller, req } = await restoreCaller(call);
  const { limits, issueTypes, codespaces: asked } = await bodyOf(call.request);
  if (!isRecord(limits))
    return invalid(
      "limits: {caps, jobs, sessions, machineMicros, ownMachineMicros}",
    );
  const { caps: saved, ...here } = limits;
  const caps = capsOf(saved);
  const accountId = await idOf(call, login);
  if (isAgentId(accountId))
    return invalid("an agent's limits are its owner's, and it has no others");
  const { codespaces, notChosen } = await codespacesOf(call, asked);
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
    { issueTypes: issueTypes ?? null, limits: here, codespaces },
  );
  return json({ notChosen });
}

/** The most repositories a restore names as having given one agent keys (the home's own cap). */
const MAX_KEY_REPOS = 100;

/**
 * @route PUT /api/admin/accounts/:login/home
 *
 * {endedAt?: ISO | null, keyRepos: ["owner/name"]}: what a restored agent's home keeps of it that the backup
 * has elsewhere, set once its grants and repositories are back. `endedAt`, when its access last ended
 * where it was backed up (GET /api/admin/accounts/:name's), in place of any end the restore's own steps
 * made there; absent, as it is. `keyRepos`, the repositories whose restored keys were given to it (their
 * keys.json), which its sessions ask for them. The instance's own restore alone, since an earlier end
 * gives back what was given between the two: nobody else moves it.
 */
async function putAdminAgentHome(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller, req } = await restoreCaller(call);
  const body = await bodyOf(call.request);
  const { endedAt, keyRepos } = body;
  const ms =
    !("endedAt" in body) || endedAt === undefined
      ? undefined
      : endedAt === null
        ? null
        : typeof endedAt === "string"
          ? Date.parse(endedAt)
          : Number.NaN;
  if (ms !== undefined && ms !== null && !(ms > 0))
    return invalid("endedAt: absent, null or an ISO 8601 time");
  if (
    !Array.isArray(keyRepos) ||
    keyRepos.length > MAX_KEY_REPOS ||
    !keyRepos.every(
      (n): n is string =>
        typeof n === "string" && n.indexOf("/") > 0 && n.length <= 201,
    )
  )
    return invalid(
      `keyRepos: at most ${String(MAX_KEY_REPOS)} repositories, as owner/name`,
    );
  const names: readonly string[] = [...new Set(keyRepos)];
  const slash = login.indexOf("/");
  if (slash <= 0) return invalid("an agent, as owner/name");
  const [accountId, homeId, found] = await Promise.all([
    idOf(call, login),
    idOf(call, login.slice(0, slash)),
    names.length === 0
      ? Promise.resolve([])
      : primary(
          call.directory,
          names.map((n) => {
            const i = n.indexOf("/");
            return repoByNameQuery(n.slice(0, i), n.slice(i + 1));
          }),
        ),
  ]);
  if (!isAgentId(accountId)) return invalid("an agent, as owner/name");
  const repoIds: number[] = [];
  for (const [i, n] of names.entries()) {
    const repo = found[i]?.[0];
    if (repo === undefined) return invalid(`keyRepos: no repository ${n}`);
    repoIds.push(repo.id);
  }
  await TenantClient.restoreAgentHome(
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
    { ...(ms === undefined ? {} : { endedAt: ms }), keyRepos: repoIds },
  );
  return new Response(null, { status: 204 });
}

export { postAdminSettings, putAdminAgentHome, restoreCaller };
