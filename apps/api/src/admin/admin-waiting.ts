// The invitations nobody has answered, and which agents made a repository, as a backup carries them and
// the instance's restore puts them back (githost/githost#197):
//
//   GET  /api/admin/orgs/:org/invitations?after=n         → {invitations: [{login, role, refs, paths, by,
//                                                            createdAt, expiresAt}], unnamed, next}
//   POST /api/admin/orgs/:org/invitations {invitations}   → {restored, unresolved}
//   POST /api/admin/repos/<owner%2Fname>/invitations      the same, for a repository
//   POST /api/admin/repos/<owner%2Fname>/makers {agents}  → {unresolved}
//
// A repository's are read with the rest of its access, at /api/repos/:r/export/:id/{invitations,makers}
// (rest/export-ops.ts). Everyone is by login. One the directory has no live account for is named in
// `unnamed` (by id, in a backup) or `unresolved` (by login, in a restore) and left out: an invitation
// needs whoever it's to and whoever it's from. Both writes are the restore's alone.
//
// Subrequests: the caller's (CALLER_CALLS) and auth's site-admin (1), then a read: the organization (1),
// its Tenant (1), the names (1); a write: the place and every login from the directory's primary (1), a
// repository's Tenant (1), the Tenant (1).
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  namedByIds,
  primary,
  reads,
  repoByNameQuery,
  repoTenantQuery,
  type Named,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { INSTANCE_RESTORE } from "@githost/lib/restore-run";
import * as TenantClient from "@githost/repo/tenant";
import type * as WaitingBackup from "@githost/repo/waiting-backup";
import { serviceClaim } from "../claims/service-claims.ts";
import { adminTenant, orgAnd } from "../rest/org-people-ops.ts";
import type { RestCall } from "../rest/rest-ops.ts";
import { bodyOf } from "./admin-account-backup.ts";
import { siteAdmin, type AdminCall, type AdminWho } from "./admin-ops.ts";
import { restoreCaller } from "./admin-settings.ts";

/** An invitation as a backup's file has it. */
interface Saved extends Pick<
  WaitingBackup.Waiting,
  "role" | "refs" | "paths" | "createdAt" | "expiresAt"
> {
  /** Who it's to. */
  readonly login: string;
  /** Who it's from. */
  readonly by: string;
}

interface SavedPage {
  readonly invitations: readonly Saved[];
  /** Whom one is to, where they or whoever it's from have no name here any more: it isn't in the backup. */
  readonly unnamed: readonly number[];
  readonly next: number | null;
}

/** The most logins one directory read takes, and so the most in one request. */
const MAX_AT_ONCE = 100;

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The login of `id`, unless it has none or its account is retired. */
function liveLogin(named: Named, id: number): string | undefined {
  const who = named.accounts.get(id) ?? named.agents.get(id);
  return who === undefined || who.retiredAt !== undefined
    ? undefined
    : who.login;
}

/** A Tenant's page with everyone by login: the names in one read (1; none for an empty page). */
async function savedPage(
  env: AdminCall["env"],
  page: WaitingBackup.WaitingPage,
): Promise<SavedPage> {
  const named = await namedByIds(
    reads(env.directory),
    page.invitations.flatMap((i) => [i.inviteeId, i.invitedBy]),
  );
  const invitations: Saved[] = [];
  const unnamed: number[] = [];
  for (const i of page.invitations) {
    const login = liveLogin(named, i.inviteeId);
    const by = liveLogin(named, i.invitedBy);
    if (login === undefined || by === undefined) {
      unnamed.push(i.inviteeId);
      continue;
    }
    const { role, refs, paths, createdAt, expiresAt } = i;
    invitations.push({ login, role, refs, paths, by, createdAt, expiresAt });
  }
  return { invitations, unnamed, next: page.next };
}

/** A repository's makers by login: the names in one read (1; none for none). */
async function savedMakers(
  env: AdminCall["env"],
  { agentIds }: WaitingBackup.Makers,
): Promise<{
  readonly agents: readonly string[];
  readonly unnamed: readonly number[];
}> {
  const named = await namedByIds(reads(env.directory), agentIds);
  const agents: string[] = [];
  const unnamed: number[] = [];
  for (const id of agentIds) {
    const login = liveLogin(named, id);
    if (login === undefined) unnamed.push(id);
    else agents.push(login);
  }
  return { agents, unnamed };
}

/** @route GET /api/admin/orgs/:org/invitations */
async function getOrgInvitations(
  call: RestCall,
  org: string,
): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const after = Number(call.url.searchParams.get("after") ?? "0");
  if (!Number.isSafeInteger(after) || after < 0)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "after must be a whole number: the last page's next",
    });
  const tenant = await adminTenant(call, req, caller.principal.id);
  const o = await orgAnd(call, org, []);
  return Response.json(
    await savedPage(
      call.env,
      await TenantClient.invitationsWaiting(
        tenant,
        { tenantId: o.org.id },
        null,
        after,
      ),
    ),
  );
}

/** The Tenant on S(api, instance-restore), for the administrator who started the restore. */
async function restoreTenant(call: AdminCall, { caller, req }: AdminWho) {
  return {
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
  };
}

/** An invitation as sent: its people by login, the rest as the Tenant takes it (which checks it). */
interface Sent {
  readonly login: string;
  readonly by: string;
  readonly rest: Omit<Saved, "login" | "by">;
}

function sentOf(v: unknown): Sent {
  if (!isRecord(v)) return invalid("invitations: each as a backup has it");
  const { login, by, role, refs, paths, createdAt, expiresAt } = v;
  if (
    typeof login !== "string" ||
    typeof by !== "string" ||
    !(
      role === "owner" ||
      role === "member" ||
      TenantClient.Reach.isRole(role)
    ) ||
    typeof createdAt !== "number" ||
    typeof expiresAt !== "number"
  )
    return invalid("invitations: each as a backup has it");
  return {
    login,
    by,
    rest: {
      role,
      refs: patterns(refs),
      paths: patterns(paths),
      createdAt,
      expiresAt,
    },
  };
}

function patterns(v: unknown): readonly string[] | null {
  if (v === null) return null;
  return Array.isArray(v) && v.every((p) => typeof p === "string")
    ? v
    : invalid("invitations: refs and paths are each a list, or null");
}

/** The place and everyone named, from the directory's primary in one batch: accounts made a moment ago are there. */
async function resolve(
  call: AdminCall,
  place: { readonly org: string } | { readonly repo: string },
  logins: readonly (readonly string[])[],
) {
  const people = (l: readonly string[]) => [
    ...new Set(l.filter((x) => !x.includes("/")).map((x) => x.toLowerCase())),
  ];
  const agents = (l: readonly string[]) => [
    ...new Set(l.filter((x) => x.includes("/")).map((x) => x.toLowerCase())),
  ];
  const [first = [], second = []] = logins;
  const full = "repo" in place ? place.repo.split("/") : [];
  const [orgs, repos, p1, a1, p2, a2] = await primary(
    reads(call.env.directory),
    [
      accountsByLoginsQuery("org" in place ? [place.org] : []),
      repoByNameQuery(full[0] ?? "", full.length === 2 ? (full[1] ?? "") : ""),
      accountsByLoginsQuery(people(first)),
      agentsByLoginsQuery(agents(first)),
      accountsByLoginsQuery(people(second)),
      agentsByLoginsQuery(agents(second)),
    ] as const,
  );
  const ids = new Map<string, number>();
  for (const a of [...p1, ...p2])
    // An organization is never invited, and invites through a person.
    if (a.retired_at === null && a.type !== "Organization")
      ids.set(a.asked, a.id);
  const owners = new Map<number, number>();
  for (const g of [...a1, ...a2]) {
    ids.set(g.asked, g.id);
    owners.set(g.id, g.owner_id);
  }
  return {
    org: orgs.find((o) => o.type === "Organization" && o.retired_at === null),
    repo: repos[0],
    ids,
    owners,
  };
}

/** The Tenant that keeps a repository's access, from the directory's primary (1). */
async function tenantIdOf(
  call: AdminCall,
  repo: { readonly id: number; readonly owner_id: number },
): Promise<number> {
  const [rows] = await primary(reads(call.env.directory), [
    repoTenantQuery(repo.id),
  ] as const);
  return rows[0]?.tenant ?? repo.owner_id;
}

/**
 * @route POST /api/admin/orgs/:org/invitations
 * @route POST /api/admin/repos/:repo/invitations
 */
async function postInvitations(
  call: AdminCall,
  place: { readonly org: string } | { readonly repo: string },
): Promise<Response> {
  const who = await restoreCaller(call);
  const { invitations } = await bodyOf(call.request);
  if (!Array.isArray(invitations) || invitations.length > MAX_AT_ONCE)
    return invalid(
      "invitations must be a list, at most " + String(MAX_AT_ONCE),
    );
  const sent = invitations.map(sentOf);
  const { org, repo, ids } = await resolve(call, place, [
    sent.map((i) => i.login),
    sent.map((i) => i.by),
  ]);
  const at = "org" in place ? org : repo;
  if (at === undefined) return notFound();
  const unresolved: { readonly login: string; readonly missing: string }[] = [];
  const found: WaitingBackup.Waiting[] = [];
  for (const { login, by, rest } of sent) {
    const inviteeId = ids.get(login.toLowerCase());
    const invitedBy = ids.get(by.toLowerCase());
    if (inviteeId === undefined || invitedBy === undefined)
      unresolved.push({ login, missing: inviteeId === undefined ? login : by });
    else found.push({ ...rest, inviteeId, invitedBy });
  }
  const tenantId = "owner_id" in at ? await tenantIdOf(call, at) : at.id;
  const { restored } = await TenantClient.restoreInvitations(
    await restoreTenant(call, who),
    { tenantId },
    { repoId: "owner_id" in at ? at.id : null, invitations: found },
  );
  return Response.json({ restored, unresolved });
}

/** @route POST /api/admin/repos/:repo/makers */
async function postMakers(call: AdminCall, full: string): Promise<Response> {
  const who = await restoreCaller(call);
  const { agents } = await bodyOf(call.request);
  if (
    !Array.isArray(agents) ||
    agents.length > MAX_AT_ONCE ||
    !agents.every((a) => typeof a === "string")
  )
    return invalid(
      "agents must be a list of logins, at most " + String(MAX_AT_ONCE),
    );
  const { repo, ids, owners } = await resolve(call, { repo: full }, [agents]);
  if (repo === undefined) return notFound();
  const agentIds: number[] = [];
  const unresolved: string[] = [];
  for (const login of agents) {
    const id = ids.get(login.toLowerCase());
    // Only the owner's own agent reaches a repository by having made it.
    if (id === undefined || owners.get(id) !== repo.owner_id)
      unresolved.push(login);
    else agentIds.push(id);
  }
  await TenantClient.restoreMakers(
    await restoreTenant(call, who),
    { tenantId: await tenantIdOf(call, repo) },
    repo.id,
    { agentIds },
  );
  return Response.json({ unresolved });
}

export {
  getOrgInvitations,
  postInvitations,
  postMakers,
  savedMakers,
  savedPage,
};
