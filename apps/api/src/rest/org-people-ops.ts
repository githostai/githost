// An organization's audit log, GitHub's route, and who may read it:
//
//   GET /api/v3/orgs/:org/audit-log
//
// For the organization's owners and site administrators. Over the org's Tenant on the caller's seal;
// when they aren't an owner, auth is asked once whether they're an administrator, and the Tenant is
// then called on api's S(api, admin) for them.
//
// Subrequests (beyond the caller's): the org in the directory (1); the caller's standing (Tenant
// membersWhich, 1); auth's site-admin (1, only for someone not an owner); the Tenant's page (1).
//
// An organization as a site administrator sets it is admin/admin-orgs.ts, which shares orgAnd and adminTenant.
import { checkSiteAdmin } from "@githost/auth/service-client";
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  primary,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Principal } from "@githost/lib/claims";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import type { AdminCall } from "../admin/admin-ops.ts";
import {
  READ_METER,
  callerOf,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";

/** Each route's subrequests beyond the caller's (routes.ts adds CALLER_CALLS). */
const ROUTE_CALLS = { auditLog: 4 } as const;

/** The largest page: the Tenant's. */
const MAX_PAGE = 100;
/** The longest login or slug asked for (main's): an agent's `owner/name` is never a member. */
const MAX_NAME = 100;

const fail = (status: number, message: string): never => {
  throw new HttpError({
    status,
    type:
      status === 400 ? "contract" : status === 404 ? "not-found" : "forbidden",
    message,
  });
};

interface Named {
  readonly id: number;
  readonly login: string;
  readonly type: string;
  readonly retired: boolean;
}

/**
 * The org and the logins asked, in one read of the directory's primary (a restore reads what it
 * has just written): 404 for no such organization. Each login asked is looked up case-insensitively,
 * a renamed one through its redirect. An agent that's retired is found only where it's asked for.
 */
async function orgAnd(
  call: RestCall,
  org: string,
  logins: readonly string[],
  which: "live" | "retired-too" = "live",
): Promise<{
  readonly org: Named;
  readonly named: ReadonlyMap<string, Named>;
}> {
  if (org === "" || org.length > MAX_NAME)
    return fail(404, "no such organization");
  const asked = logins.filter((l) => l !== "" && l.length <= MAX_NAME);
  const [rows, agents] = await primary(call.directory, [
    accountsByLoginsQuery([org, ...asked.filter((l) => !l.includes("/"))]),
    agentsByLoginsQuery(asked, which),
  ] as const);
  const named = new Map<string, Named>();
  for (const g of agents) {
    const retired = g.retired_at !== null;
    // A retired agent's name can be taken again: it's then the one at work.
    if (retired && named.has(g.asked)) continue;
    named.set(g.asked, {
      id: g.id,
      login: g.owner + "/" + g.name,
      type: "Bot",
      retired,
    });
  }
  for (const r of rows)
    named.set(r.asked, {
      id: r.id,
      login: r.login,
      type: r.type,
      retired: r.retired_at !== null,
    });
  const o = named.get(org.toLowerCase());
  if (o?.type !== "Organization") return fail(404, "no such organization");
  return { org: o, named };
}

/** The Tenant as the caller: their seal, or S(api, admin) for an administrator. */
type TenantAccess = Parameters<typeof TenantClient.members>[0];

/**
 * The Tenant to read `orgId`'s log on: the caller's seal when the Tenant says they're its owner
 * (membersWhich; outside, it answers 404), else S(api, admin) when auth says they're a site
 * administrator. Undefined for anyone else.
 */
async function ownerOrAdmin(
  call: RestCall,
  caller: RestCaller,
  orgId: number,
): Promise<TenantAccess | undefined> {
  const p = caller.principal;
  if (p === undefined) return undefined;
  const own: TenantAccess = {
    TenantDomain: call.env.TenantDomain,
    token: caller.seal,
  };
  try {
    const which = await TenantClient.membersWhich(
      own,
      { tenantId: orgId },
      { ids: [p.id] },
    );
    if (which.owners.includes(p.id)) return own;
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
  }
  return (await isSiteAdmin(call, caller, p))
    ? await adminTenant(call, caller, p.id)
    : undefined;
}

/** auth's word that a person on their own full credential is a site administrator (1 call). */
async function isSiteAdmin(
  call: RestCall,
  caller: RestCaller,
  p: Principal,
): Promise<boolean> {
  if (p.kind !== "user" || p.token !== null) return false;
  try {
    await checkSiteAdmin({
      AuthService: call.env.AuthService,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "admin",
          acting: { kind: "for", id: p.id },
          rid: caller.rid,
        },
        caller.now,
      ),
    });
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) return false;
    throw error;
  }
}

/** The Tenant on S(api, admin) for administrator `id`, who makes a change there for `reason`. */
async function adminTenant(
  call: RestCall | AdminCall,
  caller: { readonly rid: string; readonly now: number },
  id: number,
  reason?: string,
): Promise<TenantAccess> {
  return {
    TenantDomain: call.env.TenantDomain,
    reason,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "admin",
        acting: { kind: "for", id },
        rid: caller.rid,
      },
      caller.now,
    ),
  };
}

/** GitHub's words to a caller who may not read an organization's audit log. */
const AUDIT_REFUSED = "Must have admin rights to Repository.";

/** `?what=` and `?why=`: a short fixed word (Audit.What, Audit.Why), or null when absent. */
function wordOf(url: URL, name: string): string | null {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return null;
  return /^[a-z][a-z-]{0,39}$/.test(v)
    ? v
    : fail(400, name + " is a short word, as role or repository-made");
}

/**
 * `?after=`: the `_document_id` the page before ended with; null when absent. GitHub's name for it,
 * which go-github reads out of a next link.
 */
function afterOf(url: URL): number | null {
  const raw = url.searchParams.get("after");
  if (raw === null || raw === "") return null;
  const n = Number(raw);
  // Below zero for an entry put back as it was earlier.
  return Number.isSafeInteger(n)
    ? n
    : fail(400, "after is a _document_id from the page before");
}

/**
 * @route GET /api/v3/orgs/:org/audit-log
 * GitHub's route: the org's audit log, the latest to happen first, for its owners and site administrators (403
 * for anyone else, 401 signed out). `?per_page=≤100&after=<_document_id>&by=&what=&why=&key=`, Link-paged with
 * `after`; `by` is a person's login or an agent's `owner/name`: only what they did, and what followed from it. `key` is a saved key's id (`r12.3`): only what happened to it. Each entry in GitHub's keys where it has them (`@timestamp`, `_document_id`, `action`,
 * `actor`, `org`, `repo`, `user`) and githost's whole entry as `entry`: `action` is its `what`,
 * `why` what it followed from (`repository-made`).
 */
async function getAuditLog(call: RestCall, org: string): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const perPage = call.url.searchParams.get("per_page");
  const limit =
    perPage === null || perPage === ""
      ? 30
      : Number.isInteger(Number(perPage)) && Number(perPage) > 0
        ? Math.min(Number(perPage), MAX_PAGE)
        : fail(400, "per_page must be a whole number");
  const by = call.url.searchParams.get("by") ?? "";
  const o = await orgAnd(call, org, [by], "retired-too");
  const tenant = await ownerOrAdmin(call, caller, o.org.id);
  // As GitHub: the organization is there for anyone to see, so a caller who may not read its log
  // is told why (403), and one signed out to sign in (401), never that it doesn't exist.
  if (tenant === undefined) {
    if (caller.principal === undefined)
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "Requires authentication",
      });
    return fail(403, AUDIT_REFUSED);
  }
  const whose = by === "" ? undefined : o.named.get(by.toLowerCase());
  if (by !== "" && whose === undefined)
    return fail(
      400,
      "by names nobody: a person's login, or an agent's owner/name",
    );
  const page = await TenantClient.auditLog(
    tenant,
    { tenantId: o.org.id },
    {
      before: afterOf(call.url),
      limit,
      by: whose?.id ?? null,
      what: wordOf(call.url, "what"),
      why: wordOf(call.url, "why"),
      // The Tenant refuses one that's no key's id.
      key: call.url.searchParams.get("key"),
    },
  );
  const rows = page.entries.map(
    ({ seq, origin, entry, names, teams, repository, reason }) => {
      const nameOf = (id: number | undefined): string | null =>
        id === undefined
          ? null
          : (names.find((n) => n.id === id)?.name ?? null);
      const userId =
        entry.who?.kind === "account"
          ? Number(entry.who.id)
          : entry.on.kind === "account" || entry.on.kind === "agent"
            ? Number(entry.on.id)
            : undefined;
      const teamId =
        entry.who?.kind === "team"
          ? Number(entry.who.id)
          : entry.on.kind === "team"
            ? Number(entry.on.id)
            : undefined;
      const teamSlug = teams.find((t) => t.id === teamId)?.name;
      return {
        "@timestamp": entry.at,
        _document_id: String(seq),
        action: entry.what,
        why: entry.from?.why ?? null,
        // A site administrator's own words, where they gave any.
        reason,
        actor: nameOf(entry.by?.id),
        actor_id: entry.by?.id ?? null,
        org: o.org.login,
        org_id: o.org.id,
        repo: repository === null ? null : o.org.login + "/" + repository,
        repo_id: entry.on.kind === "repository" ? Number(entry.on.id) : null,
        user: nameOf(userId),
        user_id: userId ?? null,
        // GitHub's key: the team as `org/slug`.
        team: teamSlug === undefined ? null : o.org.login + "/" + teamSlug,
        created_at: entry.at,
        // Where it was written: null for the org's own, else the object that sent it (`r7`, `a12`).
        origin,
        entry,
      };
    },
  );
  const headers = new Headers({ "Content-Type": "application/json" });
  if (page.next !== null) {
    const next = new URL(call.url);
    next.searchParams.set("after", String(page.next));
    next.searchParams.set("per_page", String(limit));
    headers.set("Link", `<${next.toString()}>; rel="next"`);
  }
  return new Response(JSON.stringify(rows), { headers });
}

export { ROUTE_CALLS, adminTenant, getAuditLog, isSiteAdmin, orgAnd };
