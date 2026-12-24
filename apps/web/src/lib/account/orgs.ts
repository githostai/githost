// Organizations as the org pages read them, on auth's and repo's clients with the viewer's seal: the
// org's name in the directory, its profile from its Account (auth), and its membership and teams
// from its Tenant (repo), never the Account's. The shapes are lib/orgs.ts's.
//
// Bounds, in subrequests: readOrg 3 (the directory's login lookup, then the Account's profile
// and the Tenant's members/which, together), 4 with the base role (the Tenant's GET /, for a
// member); orgMembers 2 (the Tenant's members, the directory's names); orgTeams 1 (the Tenant's
// teams); myOrgs 2 (the viewer's home Tenant's sources, the directory's names); orgRepos 1 (the
// Tenant's directory); readLogin as readOrg, the login's own lookup included.

import { HttpError } from "@githost/lib/http-error";
import * as AccountClient from "@githost/auth/account-client";
import {
  accountByLogin,
  accountsByIds,
  isAgentId,
  MAX_LOOKUP,
  namedByIds,
  type AccountType,
  type Named,
} from "@githost/directory/read";
import * as Tenant from "@githost/repo/tenant";
import type { Org, OrgMember, OrgTeam } from "../orgs";
import type { Services } from "../services/request";

/**
 * Change what the org says of itself, its Account's profile, as one of its owners (auth refuses anyone
 * else, and a name past 200 characters or a bio past 160, 422). Empty clears either. One call.
 */
export async function saveOrgProfile(
  s: Services,
  org: OrgRef,
  change: { readonly name: string } | { readonly bio: string },
): Promise<void> {
  const e = await s.env();
  await s.withSeal((on) => {
    s.budget.spend("auth update profile");
    return AccountClient.updateProfile(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      { accountId: org.id },
      change,
    );
  });
}

/** An org as the directory names it. */
/** A member on the org's People page: their account, and whether anyone may see they belong (their own choice). */
export interface ListedMember extends OrgMember {
  readonly id: number;
  readonly public: boolean;
}

export interface OrgRef {
  readonly id: number;
  readonly login: string;
}

/** An org read for its pages: lib/orgs.ts's Org, and its id for the Tenant's reads. */
export interface OrgRead extends Org {
  readonly id: number;
}

/** A page of a list read by key: its items, the next page's key, and how many there are. */
export interface KeyPage<T> {
  readonly items: readonly T[];
  /** The key the next page starts after; null on the last. */
  readonly next: number | null;
  readonly total: number;
}

/** A page of an org's members, in login order: the next page resumes after `next` (null: the last). */
export interface MembersPage {
  readonly items: readonly ListedMember[];
  readonly next: string | null;
  readonly total: number;
}

/** How many members, or teams, an org page lists. */
export const ORG_PAGE = 50;

const tenantAccess = async (
  s: Services,
  on: string | null,
): Promise<Tenant.DomainAccess> => ({
  TenantDomain: (await s.env()).TenantDomain,
  token: on ?? undefined,
});

/**
 * The base role as the org pages offer it: none, read, write or admin. The Tenant also knows
 * triage and maintain, which no page sets; one set elsewhere reads as unknown (null).
 */
function baseRoleOf(base: Tenant.Reach.Role | null): Org["baseRole"] {
  if (base === null) return "none";
  return base === "read" || base === "write" || base === "admin" ? base : null;
}

/** The org `login` names; undefined for no account, or one that isn't an organization. */
async function orgNamed(
  s: Services,
  login: string,
): Promise<OrgRef | undefined> {
  s.budget.spend("directory account by login");
  const a = await accountByLogin(await s.directory(), login);
  return a?.type === "Organization" ? { id: a.id, login: a.login } : undefined;
}

/**
 * The org `login` names, with the viewer's standing; null when there's no such org. With `base`,
 * a member also reads the role every member has on every org repository.
 */
export async function readOrg(
  s: Services,
  login: string,
  opts: { readonly base: boolean } = { base: false },
): Promise<OrgRead | null> {
  const org = await orgNamed(s, login);
  if (org === undefined) return null;
  return readOrgOf(s, org, opts);
}

/**
 * What `login` names, in one directory lookup: an org read as readOrg reads it, another account by
 * its type, or nothing (undefined).
 */
export async function readLogin(
  s: Services,
  login: string,
  opts: { readonly base: boolean },
): Promise<
  | { readonly org: OrgRead }
  | {
      readonly org: null;
      readonly account: { login: string; type: AccountType };
    }
  | undefined
> {
  s.budget.spend("directory account by login");
  const a = await accountByLogin(await s.directory(), login);
  if (a === undefined) return undefined;
  if (a.type !== "Organization")
    return { org: null, account: { login: a.login, type: a.type } };
  return { org: await readOrgOf(s, { id: a.id, login: a.login }, opts) };
}

async function readOrgOf(
  s: Services,
  org: OrgRef,
  opts: { readonly base: boolean },
): Promise<OrgRead> {
  const e = await s.env();
  const viewer = s.viewerId;
  const [profile, which] = await s.withSeal(async (on) => {
    s.budget.spend("auth account");
    s.budget.spend("tenant members which");
    const tenant = await tenantAccess(s, on);
    return Promise.all([
      AccountClient.getAccount(
        { AccountDomain: e.AccountDomain, token: on ?? undefined },
        { accountId: org.id },
      ),
      viewer === null
        ? null
        : // repo answers 404 to anyone outside the org (TenantAuth.requireInside): an outside
          // collaborator is no member, and the page goes on to the repositories they reach.
          Tenant.membersWhich(
            tenant,
            { tenantId: org.id },
            { ids: [viewer] },
          ).catch((e: unknown) => {
            if (e instanceof HttpError && e.status === 404) return null;
            throw e;
          }),
    ]);
  });
  // How the viewer stands is the Tenant's to say: an agent inside has no member row.
  const viewerRole = viewer === null || which === null ? null : which.caller;
  // Null where the page didn't ask for it: a role nobody read isn't "no access".
  const baseRole =
    opts.base && viewerRole !== null
      ? await s.withSeal(async (on) => {
          s.budget.spend("tenant get");
          return baseRoleOf(
            (await Tenant.get(await tenantAccess(s, on), { tenantId: org.id }))
              .base,
          );
        })
      : null;
  return {
    id: org.id,
    login: org.login,
    name: profile.name !== "" ? profile.name : null,
    // Its description is its Account's bio, as a person's is (auth; at most 160 characters).
    description: profile.bio !== "" ? profile.bio : null,
    createdAt: profile.createdAt,
    publicRepos: null,
    viewerRole,
    baseRole,
  };
}

/**
 * A page of the org's active members, each with their role, in login order (the Tenant's, by its
 * logins index, as GitHub lists an org's people). Members only.
 */
export async function orgMembers(
  s: Services,
  org: OrgRef,
  cursor: string | null,
): Promise<MembersPage> {
  const answer = await orgMemberIds(s, org, cursor);
  const ids = memberIds(answer);
  s.budget.spend("directory names by id");
  return membersNamed(answer, await namedByIds(await s.directory(), ids));
}

/** A page of the org's members as the Tenant answers it, by login after `cursor`, unnamed. */
export function orgMemberIds(
  s: Services,
  org: OrgRef,
  cursor: string | null,
): Promise<Tenant.Reach.MembersAnswer> {
  return s.withSeal(async (on) => {
    s.budget.spend("tenant members");
    return Tenant.members(
      await tenantAccess(s, on),
      { tenantId: org.id },
      { after: 0, limit: ORG_PAGE, role: null, sort: "login", cursor },
    );
  });
}

/** The ids on a page of members to name: its active members'. */
export const memberIds = (answer: Tenant.Reach.MembersAnswer): number[] =>
  answer.members.filter((m) => m.state === "active").map((m) => m.accountId);

/** A page of members, named (the directory's `named`, which holds at least memberIds'). */
export function membersNamed(
  answer: Tenant.Reach.MembersAnswer,
  named: Named,
): MembersPage {
  const active = answer.members.filter((m) => m.state === "active");
  const items: ListedMember[] = [];
  for (const m of active) {
    const agent = isAgentId(m.accountId)
      ? named.agents.get(m.accountId)
      : undefined;
    const person = named.accounts.get(m.accountId);
    const login = agent?.login ?? person?.login;
    if (login === undefined) continue;
    items.push({
      id: m.accountId,
      login,
      type: agent !== undefined ? "Bot" : "User",
      role: m.role === "owner" ? "owner" : "member",
      revoked: agent === undefined && person?.revoked === true,
      public: m.public,
    });
  }
  // In the Tenant's order: by lowercased login, across pages.
  return { items, next: answer.cursor, total: answer.total };
}

/**
 * A page of the org's public members, by login after `cursor`, named: what anyone may see of who
 * belongs, each member's own choice. Read as nobody, so it's the same for everyone who isn't a member.
 * Subrequests: the Tenant, then the directory (2).
 */
export async function orgPublicMembers(
  s: Services,
  org: OrgRef,
  cursor: string | null,
): Promise<MembersPage> {
  s.budget.spend("tenant public members");
  const answer = await Tenant.publicMembers(
    await tenantAccess(s, null),
    { tenantId: org.id },
    { after: 0, limit: ORG_PAGE, role: null, sort: "login", cursor },
  );
  const ids = memberIds(answer);
  if (ids.length === 0) return { items: [], next: null, total: answer.total };
  s.budget.spend("directory names by id");
  return membersNamed(answer, await namedByIds(await s.directory(), ids));
}

/** How many of the org's members anyone may see: one row's read, for a line that names them. */
export async function orgPublicCount(
  s: Services,
  orgId: number,
): Promise<number> {
  s.budget.spend("tenant public members");
  const answer = await Tenant.publicMembers(
    await tenantAccess(s, null),
    { tenantId: orgId },
    { after: 0, limit: 1, role: null },
  );
  return answer.total;
}

/** The viewer makes their own membership public (`shown`) or private again; the Tenant refuses anyone else. */
export function setOwnPublic(
  s: Services,
  org: OrgRef,
  accountId: number,
  shown: boolean,
): Promise<void> {
  return s.withSeal(async (on) => {
    s.budget.spend("tenant public member");
    await Tenant.setPublicMember(
      await tenantAccess(s, on),
      { tenantId: org.id },
      accountId,
      shown,
    );
  });
}

/** A page of the org's teams, by id, each with how many members it has. Members only. */
export async function orgTeams(
  s: Services,
  org: OrgRef,
  after: number,
): Promise<KeyPage<OrgTeam>> {
  const answer = await s.withSeal(async (on) => {
    s.budget.spend("tenant teams");
    return Tenant.teams(
      await tenantAccess(s, on),
      { tenantId: org.id },
      { after, limit: ORG_PAGE },
    );
  });
  return {
    items: answer.teams.map((t) => ({
      slug: t.slug,
      name: t.name,
      description: null,
      members: t.members,
      repos: null,
    })),
    next: answer.next,
    total: answer.total,
  };
}

/**
 * The organizations the viewer belongs to, by login, with their role in each: the orgs their home
 * Tenant hears from. An agent has no home of its own, so it lists none.
 */
export async function myOrgs(s: Services): Promise<readonly MyOrg[]> {
  return (await myOrgsAndDeleted(s)).orgs;
}

/** An organization the viewer belongs to, and their role in it. */
export interface MyOrg {
  readonly id: number;
  readonly org: string;
  readonly role: "owner" | "member";
}

/** myOrgs, and beside them the ones an owner deleted that can still be restored. The same calls. */
export async function myOrgsAndDeleted(s: Services): Promise<{
  readonly orgs: readonly MyOrg[];
  readonly deleted: readonly (MyOrg & { readonly restorableUntil: number })[];
}> {
  const viewer = s.viewerId;
  if (viewer === null || isAgentId(viewer)) return { orgs: [], deleted: [] };
  const { sources, deleted: gone } = await s.withSeal(async (on) => {
    s.budget.spend("tenant view sources");
    return Tenant.viewSources(await tenantAccess(s, on), { tenantId: viewer });
  });
  // Only those it's a member of: a repository's collaborator (no member role) isn't one, as on GitHub.
  // The directory names at most MAX_LOOKUP at once: past that many orgs, the first of them.
  const listed = [...sources, ...gone]
    .filter((x) => x.role !== null)
    .slice(0, MAX_LOOKUP);
  if (listed.length === 0) return { orgs: [], deleted: [] };
  s.budget.spend("directory accounts by id");
  const names = await accountsByIds(
    await s.directory(),
    listed.map((x) => x.sourceId),
  );
  const orgs: MyOrg[] = [];
  const deleted: (MyOrg & { restorableUntil: number })[] = [];
  for (const x of listed) {
    const a = names.get(x.sourceId);
    if (a?.type !== "Organization") continue;
    const org: MyOrg = {
      id: x.sourceId,
      org: a.login,
      role: x.role === "owner" ? "owner" : "member",
    };
    // The directory's word: the home hears of a deletion, or a restore, a moment later.
    if (a.deletion === undefined) orgs.push(org);
    else deleted.push({ ...org, restorableUntil: a.deletion.restorableUntil });
  }
  const byLogin = (a: MyOrg, b: MyOrg): number =>
    a.org < b.org ? -1 : a.org > b.org ? 1 : 0;
  return { orgs: orgs.sort(byLogin), deleted: deleted.sort(byLogin) };
}

/** How many repositories an org page lists. */
export const ORG_REPOS_PAGE = 30;

/** A page of repositories read by cursor: its items and the next page's cursor (null on the last). */
export interface CursorPage<T> {
  readonly items: readonly T[];
  readonly next: string | null;
}

/**
 * A page of the org's repositories the viewer reaches (its Tenant ranks them: members, the base
 * role and outside grants all count), most recently pushed first.
 */
export async function orgRepos(
  s: Services,
  org: OrgRef,
  cursor: string | null,
): Promise<
  CursorPage<Tenant.Directory.RepoEntry> & {
    readonly count: Tenant.Directory.RepoCount | null;
  }
> {
  const answer = await s.withSeal(async (on) => {
    s.budget.spend("tenant directory repos");
    return Tenant.listRepos(
      await tenantAccess(s, on),
      { tenantId: org.id },
      {
        // The org's own repositories only: its Tenant also holds its agents'.
        ownerId: org.id,
        sort: "pushed",
        direction: "desc",
        cursor,
        limit: ORG_REPOS_PAGE,
      },
    );
  });
  return { items: answer.repos, next: answer.next, count: answer.count };
}
