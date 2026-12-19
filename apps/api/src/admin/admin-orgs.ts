// An organization as a backup carries it and a restore puts it back (scripts/backup.ts's accounts
// half), for a site administrator alone (siteAdmin: 401, 403):
//
//   POST /api/admin/orgs {login, fullName?, bio?, baseRole?} → 201 {login, id, type, baseRole}
//   GET  /api/admin/orgs/:org/members?after=<login>&limit=     → [{login, role}]
//   GET  /api/admin/orgs/:org/teams?after=<slug>&limit=        → [{slug, name, members}]
//   GET  /api/admin/orgs/:org/teams/:slug/members?after=&limit= → [{login, role}]
//   POST /api/admin/orgs/:org/teams {name, slug}               → 201 {slug, name}
//   PUT  /api/admin/orgs/:org/teams/:slug/members/:login {role?} → {slug, login, role}
//   PUT  /api/admin/orgs/:org/teams/:slug/repos/:repo {role}   → {slug, role}
//
// (Its members go back through PUT /api/admin/orgs/:org/members/:login, rest/org-people-ops.ts.)
//
// Apart from /api/v3's organization routes, which are for the organization's own people: those tell
// an administrator outside it nothing, give a member no role and make a team's slug from its name.
// The instance's scheduled backup makes the three reads too, as the administrator it acts for
// (instance-export.ts); siteAdmin refuses it the rest.
//
// The Tenant is called on S(api, admin) for the administrator. A page is at most 100, by id; `after`
// is the last row's login or slug (422 when it names nothing), and a page with more to come links the next.
import { registerAccount } from "@githost/auth/service-client";
import { invalidLogin, validLogin } from "@githost/auth/names";
import { primary, reads, repoByNameQuery } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { onlyFields } from "@githost/rest/body";
import { namesOf } from "@githost/rest/names";
import { serviceClaim } from "../claims/service-claims.ts";
import {
  DEFAULT_BASE,
  baseRoleOf,
  orgTextsOf,
  takenAs409,
} from "../rest/legacy-accounts-ops.ts";
import {
  adminTenant,
  afterOf,
  limitOf,
  orgAnd,
  pageOf,
  teamIdOf,
  teamNameOf,
  teamSlugOf,
} from "../rest/org-people-ops.ts";
import { roleOf } from "../rest/repo-team-grant-ops.ts";
import { bodyOf, type RestCall } from "../rest/rest-ops.ts";
import { siteAdmin } from "./admin-ops.ts";
import { ownSeal } from "./instance-export.ts";

/**
 * Each route's subrequests beyond the caller's: auth's site-admin (1), then the organization and any
 * login named in one directory read (1), a team's slug to its id (1, where one is named), the
 * Tenant's read or write (1) and a list of people's names (1). An organization's creation: auth's
 * site-admin, its POST /service/accounts, the Tenant's base role.
 */
const ROUTE_CALLS = {
  create: 3,
  members: 4,
  teams: 4,
  teamMembers: 5,
  createTeam: 3,
  addTeamMember: 4,
  grantTeam: 4,
} as const;

const fail = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

/**
 * An `after` that names nothing, as a team deleted between two pages: refused, since an empty page
 * would read as the end of the list and the backup would be missing the rest without a word.
 */
const noSuchAfter = (after: string): never =>
  fail(422, "invalid", `after: nothing here is named ${after}; start again`);

const noTeam = (): never => fail(404, "not-found", "no such team");

/** The site administrator asking, and the Tenant on S(api, admin) for them. */
async function adminOf(call: RestCall) {
  const { caller, req } = await siteAdmin(call);
  return {
    caller,
    req,
    tenant: await adminTenant(call, req, caller.principal.id),
  };
}

/**
 * @route POST /api/admin/orgs
 * Made with no owner: its owners come back among its members. 400 for a body, 409 for a login taken.
 */
async function postOrg(call: RestCall): Promise<Response> {
  const { caller, req, tenant } = await adminOf(call);
  const body = await bodyOf(call.request);
  onlyFields(body, ["login", "fullName", "bio", "baseRole"]);
  const { login, fullName, bio } = orgTextsOf(body);
  if (!validLogin(login))
    return fail(400, "contract", invalidLogin("invalid login", login));
  const base =
    body["baseRole"] === undefined
      ? DEFAULT_BASE
      : baseRoleOf(body["baseRole"]);
  const made = await registerAccount(
    {
      AuthService: call.env.AuthService,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "create",
          acting: { kind: "on", seal: ownSeal(caller) },
          rid: req.rid,
        },
        req.now,
      ),
    },
    { login, type: "Organization", name: fullName, bio, ownerless: true },
  ).catch(takenAs409);
  // Made with no owner, it has no base role until it's given one.
  await TenantClient.restoreBase(
    tenant,
    { tenantId: made.accountId },
    { base, why: "restored" },
  );
  return Response.json(
    {
      login: made.login,
      id: made.accountId,
      type: "Organization",
      baseRole: base ?? "none",
    },
    { status: 201 },
  );
}

/** @route GET /api/admin/orgs/:org/members */
async function getMembers(call: RestCall, org: string): Promise<Response> {
  const { tenant } = await adminOf(call);
  const limit = limitOf(call.url);
  const after = afterOf(call.url);
  const o = await orgAnd(call, org, after === null ? [] : [after]);
  const from =
    after === null
      ? 0
      : (o.named.get(after.toLowerCase())?.id ?? noSuchAfter(after));
  const page = await TenantClient.members(
    tenant,
    { tenantId: o.org.id },
    { after: from, limit, role: null },
  );
  return await peoplePage(call, page.members, page.next !== null, limit);
}

/** A page of people with their roles, named from the directory. */
async function peoplePage(
  call: RestCall,
  people: readonly { readonly accountId: number; readonly role: string }[],
  more: boolean,
  limit: number,
): Promise<Response> {
  const { accounts } = await namesOf(
    { directory: reads(call.env.directory) },
    [],
    people.map((p) => p.accountId),
  );
  const rows: { readonly login: string; readonly role: string }[] = [];
  for (const { accountId, role } of people) {
    const a = accounts.get(accountId);
    if (a !== undefined) rows.push({ login: a.login, role });
  }
  return pageOf(call.url, rows, rows.at(-1)?.login, more, limit);
}

/** @route GET /api/admin/orgs/:org/teams */
async function getTeams(call: RestCall, org: string): Promise<Response> {
  const { tenant } = await adminOf(call);
  const limit = limitOf(call.url);
  const after = afterOf(call.url);
  const o = await orgAnd(call, org, []);
  const from =
    after === null
      ? 0
      : ((await teamIdOf(tenant, o.org.id, after)) ?? noSuchAfter(after));
  const page = await TenantClient.teams(
    tenant,
    { tenantId: o.org.id },
    { after: from, limit },
  );
  const rows = page.teams.map(({ slug, name, members }) => ({
    slug,
    name,
    members,
  }));
  return pageOf(call.url, rows, rows.at(-1)?.slug, page.next !== null, limit);
}

/** @route GET /api/admin/orgs/:org/teams/:slug/members */
async function getTeamMembers(
  call: RestCall,
  org: string,
  slug: string,
): Promise<Response> {
  const { tenant } = await adminOf(call);
  const limit = limitOf(call.url);
  const after = afterOf(call.url);
  const o = await orgAnd(call, org, after === null ? [] : [after]);
  const teamId = (await teamIdOf(tenant, o.org.id, slug)) ?? noTeam();
  const from =
    after === null
      ? 0
      : (o.named.get(after.toLowerCase())?.id ?? noSuchAfter(after));
  const page = await TenantClient.teamMembers(
    tenant,
    { tenantId: o.org.id },
    teamId,
    { after: from, limit },
  );
  return await peoplePage(call, page.members, page.next !== null, limit);
}

/** @route POST /api/admin/orgs/:org/teams */
async function postTeam(call: RestCall, org: string): Promise<Response> {
  const { tenant } = await adminOf(call);
  const body = await bodyOf(call.request);
  onlyFields(body, ["name", "slug"]);
  const name = teamNameOf(body["name"]);
  const slug = teamSlugOf(
    body["slug"] ?? fail(400, "contract", "slug must be a team's slug"),
    name,
  );
  const o = await orgAnd(call, org, []);
  const made = await TenantClient.createTeam(
    tenant,
    { tenantId: o.org.id },
    { slug, name },
  );
  return Response.json({ slug: made.slug, name: made.name }, { status: 201 });
}

/**
 * @route PUT /api/admin/orgs/:org/teams/:slug/members/:login
 * `role` absent adds a member, or leaves the role they have. 422 for someone not the organization's.
 */
async function putTeamMember(
  call: RestCall,
  org: string,
  slug: string,
  login: string,
): Promise<Response> {
  const { tenant } = await adminOf(call);
  const body = await bodyOf(call.request);
  onlyFields(body, ["role"]);
  const asked = body["role"];
  if (asked !== undefined && asked !== "member" && asked !== "maintainer")
    return fail(400, "contract", "role must be member or maintainer");
  const o = await orgAnd(call, org, [login]);
  const teamId = (await teamIdOf(tenant, o.org.id, slug)) ?? noTeam();
  const person = o.named.get(login.toLowerCase());
  const notMember = (name: string): never =>
    fail(422, "invalid", `${name} is not a member of ${o.org.login}`);
  if (person === undefined || person.type === "Organization")
    return notMember(login);
  const role = await TenantClient.putTeamMember(
    tenant,
    { tenantId: o.org.id },
    teamId,
    person.id,
    asked,
  ).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 422)
      return notMember(person.login);
    throw error;
  });
  return Response.json({ slug, login: person.login, role });
}

/**
 * @route PUT /api/admin/orgs/:org/teams/:slug/repos/:repo
 * The team's role on one of the organization's repositories, by the repository's bare name.
 */
async function putTeamRepo(
  call: RestCall,
  org: string,
  slug: string,
  name: string,
): Promise<Response> {
  const { tenant } = await adminOf(call);
  const body = await bodyOf(call.request);
  onlyFields(body, ["role"]);
  const role = roleOf(body["role"]);
  // The primary: a restore reads what it has just written.
  const [rows] = await primary(reads(call.env.directory), [
    repoByNameQuery(org, name),
  ] as const);
  const repo = rows[0];
  if (repo?.owner_type !== "Organization")
    return fail(404, "not-found", "no such repository");
  const teamId = (await teamIdOf(tenant, repo.owner_id, slug)) ?? noTeam();
  await TenantClient.putTeamGrant(
    tenant,
    { tenantId: repo.owner_id },
    teamId,
    repo.id,
    { role, refs: null, paths: null },
  );
  return Response.json({ slug, role });
}

export {
  ROUTE_CALLS,
  getMembers,
  getTeamMembers,
  getTeams,
  postOrg,
  postTeam,
  putTeamMember,
  putTeamRepo,
};
