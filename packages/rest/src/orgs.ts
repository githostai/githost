// Organizations (docs/api/v3.md): `GET /orgs/:org`, its repositories, members and teams, and
// `GET /user/orgs`. An org's profile is its Account
// object's; its membership, teams and base role are its Tenant's (`t<orgId>`), never the Account's.

import { getAccount } from "@githost/auth/account-client";
import { HttpError } from "@githost/lib/http-error";
import {
  accountsByIds,
  accountsByLogins,
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
  isAgentId,
  type DirectoryAccount,
} from "@githost/directory/read";
import {
  orgListShape,
  orgMembershipShape,
  orgShape,
  teamMembershipShape,
  teamShape,
  type OrgStanding,
} from "@githost/github-shapes/orgs";
import { repoListShape } from "@githost/github-shapes/repos";
import { simpleUser } from "@githost/github-shapes/users";
import {
  get as getTenant,
  isPublicMember,
  members as tenantMembers,
  membersWhich,
  publicMembers as tenantPublicMembers,
  teamMembers as tenantTeamMembers,
  teamNamed,
  teamRepos as tenantTeamRepos,
  teams as tenantTeams,
  viewSources,
} from "@githost/repo/tenant";
import type { Deps, Viewer } from "./deps.ts";
import { cloneUrl, namesOf, notFound, orgNamed, signedIn } from "./names.ts";
import {
  cursorOf,
  emptyPage,
  idKeyOf,
  keyOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";
import { type RepoKinds, type RepoOrder, tenantRepoPage } from "./listing.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getOrg: 4,
  orgRepos: 2,
  orgMembers: 4,
  orgPublicMembers: 3,
  orgPublicMember: 2,
  orgTeams: 3,
  userOrgs: 2,
  callerOrgs: 2,
  orgMember: 3,
  orgMembership: 2,
  orgTeam: 3,
  orgTeamMembers: 5,
  orgTeamMembership: 3,
  orgTeamRepos: 2,
} as const;

/**
 * The caller's standing in `org`: anonymous callers stand nowhere, with no call; anyone else, a
 * site administrator too, is asked of the org's Tenant (membersWhich: 1 call). The base role is
 * getOrg's to read (only members see it); here it's null.
 */
async function standing(
  deps: Deps,
  org: DirectoryAccount,
  whom: For,
): Promise<OrgStanding> {
  const baseRole = null;
  const v = deps.viewer;
  if (v === undefined) return { member: false, role: null, baseRole };
  // The Tenant tells only those inside who's a member, and how the caller itself stands (an agent
  // through its roles and its owner, never a member row of its own); to anyone else it isn't
  // there, which here means the caller isn't one.
  const which = await outsideIsNone(
    membersWhich(deps.tenant, { tenantId: org.id }, { ids: [v.accountId] }),
    null,
    whom,
  );
  const role = which === null ? null : which.caller;
  return { member: role !== null, role, baseRole };
}

/**
 * Who a read is for. `anyone`: a caller outside is answered something else (the public members). `members`:
 * they're refused, so an agent that an owner could make a member hears that, in the Tenant's words
 * (TenantAuth.membersOnly), where anyone else hears Not Found.
 */
type For = "anyone" | "members";

/** What a Tenant read answers, or `none` where the caller is outside it. */
async function outsideIsNone<T, N>(
  read: Promise<T>,
  none: N,
  whom: For,
): Promise<T | N> {
  try {
    return await read;
  } catch (e) {
    if (
      e instanceof HttpError &&
      (e.status === 404 || (e.type === "members-only" && whom === "anyone"))
    )
      return none;
    throw e;
  }
}

/**
 * `GET /orgs/:org`, with the caller's standing (members see the base role and their own).
 * Calls: directory accountByLogin, then auth getAccount, Tenant membersWhich and, for a signed-in
 * caller, the Tenant's GET / for the base role, together (4; 2 for an anonymous caller).
 */
export async function getOrg(deps: Deps, login: string) {
  const org = await orgNamed(deps, login);
  const [view, s, base] = await Promise.all([
    getAccount(deps.auth, { accountId: org.id }),
    standing(deps, org, "anyone"),
    deps.viewer === undefined
      ? null
      : outsideIsNone(
          getTenant(deps.tenant, { tenantId: org.id }).then((t) => t.base),
          null,
          "anyone",
        ),
  ]);
  return orgShape(
    deps.origin,
    {
      id: org.id,
      login: org.login,
      name: view.name,
      description: view.bio,
      createdAt: view.createdAt,
    },
    { ...s, baseRole: s.member ? base : null },
  );
}

/** GitHub's default order of an org's repositories: newest first. */
const NEWEST: RepoOrder = { sort: "created", direction: null };

/**
 * `GET /orgs/:org/repos`: the org's repositories the caller reaches (its Tenant ranks them, so
 * members, the base role and outside grants all count there), in `order` (GitHub's `sort` and
 * `direction`). Calls: directory
 * accountByLogin, then Tenant listRepos (2).
 */
export async function orgRepos(
  deps: Deps,
  login: string,
  q: PageQuery,
  order: RepoOrder = NEWEST,
  kinds: RepoKinds = {},
): Promise<Page<ReturnType<typeof repoListShape>>> {
  const { limit, skip } = spanOf(q);
  const after = keyOf(q, "name");
  return tenantRepoPage(
    deps,
    await orgNamed(deps, login),
    after,
    order,
    { limit, skip },
    kinds,
  );
}

/** `?role=` of `GET /orgs/:org/members`. */
export type MemberRoleFilter = "all" | "admin" | "member";

/**
 * `GET /orgs/:org/members`: members see the active members, by id (`admin`: the owners;
 * `member`: the rest, filtered in the Tenant's read, so pages stay full); anyone else, signed out
 * too, sees the public ones, as GitHub does, paged and filtered alike. `total` is the Tenant's count
 * of the role asked, of the public ones for those outside. An owned agent is named `owner/name`.
 * Calls: directory accountByLogin, Tenant membersWhich (none signed out), Tenant members or
 * publicMembers, then the directory batch of the page's names (4).
 */
export async function orgMembers(
  deps: Deps,
  login: string,
  q: PageQuery & { readonly role?: MemberRoleFilter | undefined },
): Promise<Page<ReturnType<typeof simpleUser>>> {
  const org = await orgNamed(deps, login);
  const member = (await standing(deps, org, "anyone")).member;
  return memberPage(deps, org, q, member ? tenantMembers : tenantPublicMembers);
}

/**
 * `GET /orgs/:org/public_members`: the org's public members, to anyone, signed in or not, paged
 * and filtered as `/members` is. A member who shows is a person: an agent's membership is never
 * public. Calls: directory accountByLogin, Tenant publicMembers, then the directory batch of the
 * page's names (3).
 */
export async function orgPublicMembers(
  deps: Deps,
  login: string,
  q: PageQuery & { readonly role?: MemberRoleFilter | undefined },
): Promise<Page<ReturnType<typeof simpleUser>>> {
  return memberPage(deps, await orgNamed(deps, login), q, tenantPublicMembers);
}

/** A members page of `org`, read by `read` (every member, or the public ones), named. 2 calls. */
async function memberPage(
  deps: Deps,
  org: DirectoryAccount,
  q: PageQuery & { readonly role?: MemberRoleFilter | undefined },
  read: typeof tenantMembers,
): Promise<Page<ReturnType<typeof simpleUser>>> {
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  const want = q.role ?? "all";
  const answer = await read(
    deps.tenant,
    { tenantId: org.id },
    {
      after,
      limit,
      skip,
      role: want === "all" ? null : want === "admin" ? "owner" : "member",
    },
  );
  const ids = answer.members
    .filter((m) => m.state === "active")
    .map((m) => m.accountId);
  const { accounts } = await namesOf(deps, [], ids);
  const items: ReturnType<typeof simpleUser>[] = [];
  for (const id of ids) {
    const a = accounts.get(id);
    if (a !== undefined) items.push(simpleUser(deps.origin, a));
  }
  return {
    items,
    next: answer.next === null ? null : cursorOf("id", answer.next),
    total: answer.total,
  };
}

/**
 * `GET /orgs/:org/teams`: members only (others 404), by id, with the Tenant's count of them.
 * Calls: directory accountByLogin, Tenant membersWhich, Tenant teams (3).
 */
export async function orgTeams(
  deps: Deps,
  login: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof teamShape>>> {
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  signedIn(deps);
  const org = await orgNamed(deps, login);
  if (!(await standing(deps, org, "members")).member) throw notFound();
  const answer = await tenantTeams(
    deps.tenant,
    { tenantId: org.id },
    { after, limit, skip },
  );
  return {
    items: answer.teams.map((t) =>
      teamShape(deps.origin, org, {
        id: t.teamId,
        slug: t.slug,
        name: t.name,
        members: t.members,
      }),
    ),
    next: answer.next === null ? null : cursorOf("id", answer.next),
    total: answer.total,
  };
}

/** GitHub's name for a member's role in an org list: "admin" for an owner. */
const listRole = (
  role: "owner" | "member" | null,
): "admin" | "member" | undefined =>
  role === "owner" ? "admin" : role === "member" ? "member" : undefined;

/**
 * The organizations `accountId`, the caller, is a member of, by id: the sources its home Tenant reads
 * where it knows it as one. None for an agent, which has no home of its own (0 calls). 1 call.
 */
async function membershipsOf(deps: Deps, accountId: number) {
  if (isAgentId(accountId)) return [];
  const { sources } = await viewSources(deps.tenant, { tenantId: accountId });
  return sources
    .filter((s) => s.role !== null)
    .sort((a, b) => a.sourceId - b.sourceId);
}

/** The caller's organizations, all of them, by id: GraphQL's `User.organizations`. 2 calls. */
export async function callerOrgs(
  deps: Deps,
  accountId: number,
): Promise<readonly DirectoryAccount[]> {
  const ids = (await membershipsOf(deps, accountId)).map((m) => m.sourceId);
  if (ids.length === 0) return [];
  const found = await accountsByIds(deps.directory, ids);
  const orgs: DirectoryAccount[] = [];
  for (const id of ids) {
    const a = found.get(id);
    // One deleted a moment ago: the caller's home hears of it just after the directory.
    if (a?.type === "Organization" && a.deletion === undefined) orgs.push(a);
  }
  return orgs;
}

/**
 * `GET /user/orgs`: the caller's organizations, by id: the sources their home Tenant reads where it
 * knows them as a member (GitHub lists only those; a repository's collaborator isn't one), each with the caller's role as the source last said it. None for an anonymous caller or an agent, which has no home of
 * its own (0 calls). Calls: Tenant viewSources at the caller's home, then directory
 * accountsByIds for the page (2).
 */
export async function userOrgs(
  deps: Deps,
  q: PageQuery,
): Promise<Page<ReturnType<typeof orgListShape>>> {
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  const v = signedIn(deps);
  const member = await membershipsOf(deps, v.accountId);
  if (member.length === 0) return emptyPage();
  const roles = new Map(member.map((s) => [s.sourceId, s.role]));
  const ids = member.map((s) => s.sourceId).filter((id) => id > after);
  const page = ids.slice(skip, skip + limit);
  const orgs = await accountsByIds(deps.directory, page);
  const items: ReturnType<typeof orgListShape>[] = [];
  for (const id of page) {
    const a = orgs.get(id);
    // One deleted a moment ago: the caller's home hears of it just after the directory.
    if (a?.type === "Organization" && a.deletion === undefined)
      items.push(orgListShape(deps.origin, a, listRole(roles.get(id) ?? null)));
  }
  const last = page.at(-1);
  return {
    items,
    next:
      ids.length > skip + limit && last !== undefined
        ? cursorOf("id", last)
        : null,
  };
}

// ---- one member, one team ----

/** A team slug as the Tenant keeps them (its teamOf); anything else names no team. */
const TEAM_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

/**
 * The org and the person asked about, in one directory query: 404 for no such org; `person`
 * undefined when the login names no user or agent. 1 call.
 */
async function orgAndPerson(
  deps: Deps,
  orgLogin: string,
  login: string,
): Promise<{
  readonly org: DirectoryAccount;
  readonly person: DirectoryAccount | undefined;
}> {
  const found = await accountsByLogins(deps.directory, [orgLogin, login]);
  const org = found.get(orgLogin.toLowerCase());
  if (org?.type !== "Organization") throw notFound();
  const asked = found.get(login.toLowerCase());
  return { org, person: asked?.type === "Organization" ? undefined : asked };
}

/**
 * Of the caller and `person`, which are the org's members (one Tenant membersWhich): null when the
 * caller isn't one, as the Tenant answers anyone outside; otherwise `person`'s role, null for none.
 * 1 call.
 */
async function roleAsMember(
  deps: Deps,
  org: DirectoryAccount,
  viewer: Viewer,
  person: DirectoryAccount | undefined,
  whom: For,
): Promise<{ readonly role: "owner" | "member" | null } | null> {
  const ids = [viewer.accountId];
  if (person !== undefined && person.id !== viewer.accountId)
    ids.push(person.id);
  const which = await outsideIsNone(
    membersWhich(deps.tenant, { tenantId: org.id }, { ids }),
    null,
    whom,
  );
  // How the caller stands is the Tenant's to say: an agent inside has no member row of its own.
  if (which === null || which.caller === null) return null;
  // Who's asked about is by the member rows: an agent reading here isn't a member for that.
  const role =
    person === undefined
      ? null
      : which.owners.includes(person.id)
        ? "owner"
        : which.members.includes(person.id)
          ? "member"
          : null;
  return { role };
}

/**
 * The org and the person asked about, and that person's role, for the signed-in caller who is the
 * org's member: 404 unless the caller is one, and for no such
 * org. Anonymous callers are refused 401 before any call. Calls: orgAndPerson, roleAsMember (2).
 */
async function memberAsking(
  deps: Deps,
  orgLogin: string,
  login: string,
): Promise<{
  readonly org: DirectoryAccount;
  readonly person: DirectoryAccount | undefined;
  readonly role: "owner" | "member" | null;
}> {
  const viewer = signedIn(deps);
  const { org, person } = await orgAndPerson(deps, orgLogin, login);
  const asMember = await roleAsMember(deps, org, viewer, person, "members");
  if (asMember === null) throw notFound();
  return { org, person, role: asMember.role };
}

/** Whether `person`'s membership of `org` is public: never an agent's, with no call (else 1). */
async function shows(
  deps: Deps,
  org: DirectoryAccount,
  person: DirectoryAccount,
): Promise<boolean> {
  return (
    !isAgentId(person.id) &&
    (await isPublicMember(deps.tenant, { tenantId: org.id }, person.id))
  );
}

/**
 * `GET /orgs/:org/members/:username` (api answers 204 for true): to the org's members, whether
 * they're a member, 404 when not; to anyone else, signed out too, whether their membership is
 * public, 404 when it isn't, as GitHub answers a non-member. Calls: orgAndPerson, roleAsMember (not
 * signed out), Tenant isPublicMember for one outside (3).
 */
export async function orgMember(
  deps: Deps,
  orgLogin: string,
  login: string,
): Promise<true> {
  const { org, person } = await orgAndPerson(deps, orgLogin, login);
  if (person === undefined) throw notFound();
  const asMember =
    deps.viewer === undefined
      ? null
      : await roleAsMember(deps, org, deps.viewer, person, "anyone");
  const found =
    asMember === null ? await shows(deps, org, person) : asMember.role !== null;
  if (!found) throw notFound();
  return true;
}

/**
 * `GET /orgs/:org/public_members/:username` (api answers 204 for true): whether their membership is
 * public, to anyone, signed in or not; 404 when it isn't, for no such person, and for an agent, whose
 * never is. Calls: orgAndPerson, Tenant isPublicMember (2).
 */
export async function orgPublicMember(
  deps: Deps,
  orgLogin: string,
  login: string,
): Promise<true> {
  const { org, person } = await orgAndPerson(deps, orgLogin, login);
  if (person === undefined || !(await shows(deps, org, person)))
    throw notFound();
  return true;
}

/**
 * `GET /orgs/:org/memberships/:username`: their membership, `admin` for an owner; 404 for one who
 * isn't a member. Members ask, anyone else 404, anonymous 401. Calls: memberAsking (2).
 */
export async function orgMembership(
  deps: Deps,
  orgLogin: string,
  login: string,
) {
  const { org, person, role } = await memberAsking(deps, orgLogin, login);
  if (person === undefined || role === null) throw notFound();
  return orgMembershipShape(deps.origin, org, shapeOf(person), role);
}

/** A directory account as the shapes name it. */
const shapeOf = (a: DirectoryAccount) => ({
  id: a.id,
  login: a.login,
  type: a.type,
});

/**
 * The org, once the signed-in caller is its member (404 otherwise, and for no such org; 401
 * anonymous), and the team `slug` names there with, given `accountId`, whether that account is on
 * it (404 for no such team). The Tenant's by-slug read refuses a non-member too. Calls: directory
 * accountByLogin, Tenant membersWhich, Tenant teamNamed (3).
 */
async function teamAsking(
  deps: Deps,
  orgLogin: string,
  slug: string,
  accountId?: number,
) {
  signedIn(deps);
  if (!TEAM_SLUG.test(slug)) throw notFound();
  const org = await orgNamed(deps, orgLogin);
  if (!(await standing(deps, org, "members")).member) throw notFound();
  const named = await teamNamed(
    deps.tenant,
    { tenantId: org.id },
    slug,
    accountId,
  );
  return { org, ...named };
}

/** A Tenant team as teamShape takes it. */
const teamOf = (t: {
  readonly teamId: number;
  readonly slug: string;
  readonly name: string;
  readonly members: number;
}) => ({ id: t.teamId, slug: t.slug, name: t.name, members: t.members });

/**
 * `GET /orgs/:org/teams/:team_slug`: the team, members only (others 404, anonymous 401). Calls:
 * teamAsking (3).
 */
export async function orgTeam(deps: Deps, orgLogin: string, slug: string) {
  const { org, team } = await teamAsking(deps, orgLogin, slug);
  return teamShape(deps.origin, org, teamOf(team));
}

/** `?role=` of `GET /orgs/:org/teams/:team_slug/members`, GitHub's. */
export type TeamRoleFilter = "all" | "member" | "maintainer";

/**
 * `GET /orgs/:org/teams/:team_slug/members`: the team's members by id, members only (others
 * 404, anonymous 401); `role` `member` or `maintainer` keeps those with that role on the team,
 * filtered in the Tenant's read, so pages stay full. Calls: teamAsking (3), Tenant teamMembers,
 * then the directory batch of the page's names (5).
 */
export async function orgTeamMembers(
  deps: Deps,
  orgLogin: string,
  slug: string,
  q: PageQuery & { readonly role?: TeamRoleFilter | undefined },
): Promise<Page<ReturnType<typeof simpleUser>>> {
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  const { org, team } = await teamAsking(deps, orgLogin, slug);
  const answer = await tenantTeamMembers(
    deps.tenant,
    { tenantId: org.id },
    team.teamId,
    { after, limit, skip },
    q.role === undefined || q.role === "all" ? undefined : q.role,
  );
  const { accounts } = await namesOf(deps, [], answer.accountIds);
  const items: ReturnType<typeof simpleUser>[] = [];
  for (const id of answer.accountIds) {
    const a = accounts.get(id);
    if (a !== undefined) items.push(simpleUser(deps.origin, a));
  }
  return {
    items,
    next: answer.next === null ? null : cursorOf("id", answer.next),
  };
}

/**
 * `GET /orgs/:org/teams/:team_slug/memberships/:username`: their team membership (`active`, with
 * their role on the team, `member` or `maintainer`), 404 when they aren't on the team or there's no such user.
 * Members only (others 404, anonymous 401). An agent goes by its `owner/name`, as PUT takes it. Calls:
 * one directory batch (the org, and the person or the agent), Tenant membersWhich, Tenant teamNamed
 * with the account (3).
 */
export async function orgTeamMembership(
  deps: Deps,
  orgLogin: string,
  slug: string,
  login: string,
) {
  const viewer = signedIn(deps);
  if (!TEAM_SLUG.test(slug)) throw notFound();
  const agentLogin = login.includes("/");
  const [accounts, agents] = await batch(deps.directory, [
    accountsByLoginsQuery(agentLogin ? [orgLogin] : [orgLogin, login]),
    agentsByLoginsQuery(agentLogin ? [login] : []),
  ] as const);
  const org = accounts.find((a) => a.asked === orgLogin.toLowerCase());
  if (org?.type !== "Organization") throw notFound();
  const which = await membersWhich(
    deps.tenant,
    { tenantId: org.id },
    { ids: [viewer.accountId] },
  );
  if (which.caller === null) throw notFound();
  const user = agentLogin
    ? undefined
    : accounts.find((a) => a.asked === login.toLowerCase());
  const agent = agents[0];
  const person =
    user !== undefined && user.type !== "Organization"
      ? { id: user.id, login: user.login }
      : agent !== undefined
        ? { id: agent.id, login: agent.owner + "/" + agent.name }
        : undefined;
  if (person === undefined) throw notFound();
  const { onTeam, role } = await teamNamed(
    deps.tenant,
    { tenantId: org.id },
    slug,
    person.id,
  );
  if (onTeam !== true || role === null) throw notFound();
  return teamMembershipShape(deps.origin, org.login, slug, person.login, role);
}

/**
 * `GET /orgs/:org/teams/:team_slug/repos`: the team's repositories by id, each with the team's role
 * in `permissions` and `role_name`; members only (the Tenant answers anyone else, and an unknown
 * team, 404; anonymous 401). A token limited to some repositories (`only`) lists those alone, as
 * every list does. Calls: directory accountByLogin, Tenant teamRepos (2).
 */
export async function orgTeamRepos(
  deps: Deps,
  orgLogin: string,
  slug: string,
  q: PageQuery,
  only: readonly number[] | "all",
): Promise<Page<ReturnType<typeof repoListShape>>> {
  signedIn(deps);
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  if (!TEAM_SLUG.test(slug)) throw notFound();
  const org = await orgNamed(deps, orgLogin);
  const answer = await tenantTeamRepos(
    deps.tenant,
    { tenantId: org.id },
    slug,
    { after, limit, skip },
  );
  const owner = { id: org.id, login: org.login, type: org.type };
  return {
    items: answer.repos
      .filter((r) => only === "all" || only.includes(r.repoId))
      .map((r) =>
        repoListShape(
          {
            repoId: r.repoId,
            name: r.name,
            visibility:
              r.visibility === "public" || r.visibility === "internal"
                ? r.visibility
                : "private",
            createdAt: r.createdAt,
            role: r.role,
          },
          {
            origin: deps.origin,
            owner,
            cloneUrl: cloneUrl(deps.origin, org.login, r.name),
          },
        ),
      ),
    next: answer.next === null ? null : cursorOf("id", answer.next),
  };
}
