// A repository's Access settings on its owner's Tenant with the viewer's seal: everyone who can reach it, by role,
// whatever way they came by it (each with the refs and paths a writer's pushes are limited to), the
// invitations not yet accepted, and the teams granted it. The Tenant decides who may: a
// repository admin reads and changes all of it. As platform's REST does, somebody from outside is invited (and
// holds the role once they accept), and a member of its organization or an agent of its owner's is granted at once.
// Names come from the directory, in one call.
//
// Bounds, in subrequests: accessView 5 at most (the Tenant's people by role, invitations, the
// repository's teams and the org's teams, under one seal, then one directory naming); each action
// 1 to 2 (the directory's id for a login, or the Tenant's for a team's slug, then the Tenant).

import * as Tenant from "@githost/repo/tenant";
import { agentsByLogins, isAgentId, namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { liftedBy } from "@githost/lib/lifted-by";
import type { Collaborator, Permission, RepoTeam } from "../access";
import { accountIdOf } from "../account/org-settings";
import type { Services } from "../services/request";
import { GROUP_TITLE, type GroupKey } from "../people";
import type { Reaching } from "../still-in";
import type { FoundRepo } from "./page";
import { sourceOf } from "./people";

/** People a page of one role lists; the Tenant's page. */
export const ACCESS_PAGE = 100;

/** Teams of the org the add-a-team menu suggests. */
const ORG_TEAMS = 100;

/** The Tenant's roles as the page's GitHub-named permissions. */
const PERMISSION: Record<Tenant.Reach.Role, Permission> = {
  read: "pull",
  triage: "triage",
  write: "push",
  maintain: "maintain",
  admin: "admin",
};

/** The page's permissions as the Tenant's roles. */
export const ROLE: Record<Permission, Tenant.Reach.Role> = {
  pull: "read",
  triage: "triage",
  push: "write",
  maintain: "maintain",
  admin: "admin",
};

/** An invitation not yet accepted, as the Invited list shows it. */
export interface AccessInvite {
  readonly id: number;
  readonly login: string;
  readonly type: "User" | "Bot";
  readonly permission: Permission;
  readonly inviter: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  /**
   * A person's agent: that person, whose access holds it once it's accepted, whatever role it's offered. Null for an
   * organization's, held to whoever started it, and for a person.
   */
  readonly heldTo: string | null;
  /** The role here of the person an agent works for, null with none; undefined for a person, or where it isn't known. */
  readonly personRole: Tenant.Reach.Role | null | undefined;
}

/** Who has one role here, as they act: an agent at most as the person it acts for. */
export interface AccessGroup {
  readonly key: GroupKey;
  readonly title: string;
  readonly collaborators: readonly Collaborator[];
  /** For more of this group, as `after` with its `key`; null when there are no more. */
  readonly next: string | null;
  /** How many have it; undefined where not everyone was read. */
  readonly total: number | undefined;
}

/** Whom the page is asked for: everyone, each role's first; or one role a page after `after`; or those `find` or `everywhere` names. */
export interface AccessAsk {
  readonly role: GroupKey | undefined;
  readonly after: string | null;
  /** Part of a login; "" for everyone. */
  readonly find: string;
  /** Only agents with a role on every repository of the owner's. */
  readonly everywhere: boolean;
  /** Only those who can write to the default branch. */
  readonly writesMain: boolean;
}

/** Everything the page reads. `hidden`: the repository's teams, which the Tenant shows its admins only. */
export interface AccessView {
  /** Everyone who can reach it that was asked for, highest role first. */
  readonly groups: readonly AccessGroup[];
  /** Agents among them with a role on every repository of the owner's; null where not everyone was read. */
  readonly everywhere: number | null;
  /** Of those who can write here, how many can write to the default branch and how many only to others; undefined where not everyone was read. */
  readonly writers: Tenant.Reach.PeopleByRoleAnswer["writers"];
  /** Agents given all of the owner's repositories, but shut out of this one. */
  readonly shutOut: readonly {
    readonly login: string;
    readonly maker: {
      readonly login: string;
      readonly type: "User" | "Bot";
    };
    readonly person: Collaborator["person"];
  }[];
  readonly invites: AccessInvite[];
  /** The Tenant had more invitations than it lists at once (100). */
  readonly invitesMore: boolean;
  /** The Tenant refused them, so whether anyone is invited isn't known. */
  readonly invitesUnread: boolean;
  readonly teams: RepoTeam[];
  /** The org's teams not granted it yet, for the add menu; null when the owner isn't an org. */
  readonly orgTeams: { slug: string; name: string }[] | null;
  /** The organization that owns it; null when a person does. */
  readonly orgId: number | null;
  readonly orgTeamsMore: boolean;
  /** The viewer owns the org: only its owners grant its teams. */
  readonly orgOwner: boolean;
  readonly hidden: boolean;
}

const tenantOf = (r: FoundRepo): Tenant.Ref => ({
  tenantId: r.view.repo.tenantId,
});

/** `f` on the repository's Tenant with the viewer's seal. */
async function onTenant<T>(
  s: Services,
  f: (t: Tenant.DomainAccess) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) =>
    f({ TenantDomain: e.TenantDomain, token: on ?? undefined }),
  );
}

/** `p`, or null for the Tenant's refusal (a 4xx): not an org, or not the viewer's to read. */
const orNull = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e: unknown) => {
    if (e instanceof HttpError && e.status < 500) return null;
    throw e;
  });

/** The page's reads: who can reach it, invitations, and teams. */
export async function accessView(
  s: Services,
  r: FoundRepo,
  ask: AccessAsk,
): Promise<AccessView> {
  const ref = tenantOf(r);
  const repoId = r.repoId;
  const read = await onTenant(s, (t) => {
    s.budget.spend("tenant people");
    s.budget.spend("tenant invitations");
    s.budget.spend("tenant repository teams");
    if (r.detail.ownerIsOrg === true) s.budget.spend("tenant teams");
    s.budget.spend("tenant members which");
    const viewer = s.viewerId;
    return Promise.all([
      Tenant.peopleByRole(t, ref, {
        repoId,
        role:
          ask.role === undefined
            ? undefined
            : ask.role === "none"
              ? null
              : ask.role,
        after: ask.after,
        limit: ACCESS_PAGE,
        find: ask.find === "" ? undefined : ask.find,
        everywhere: ask.everywhere,
        ref: r.view.empty
          ? undefined
          : `refs/heads/${r.view.repo.defaultBranch}`,
        writesRef: ask.writesMain,
      }),
      orNull(Tenant.invitations(t, ref, { kind: "repo", repoId })),
      orNull(Tenant.repoTeams(t, ref, repoId)),
      // An org's teams, for the add menu; a person has none.
      r.detail.ownerIsOrg === true
        ? orNull(Tenant.teams(t, ref, { after: 0, limit: ORG_TEAMS }))
        : Promise.resolve(null),
      viewer === null
        ? Promise.resolve(null)
        : orNull(Tenant.membersWhich(t, ref, { ids: [viewer] })),
    ]);
  });
  const [people, invitations, repoTeams, orgTeams, which] = read;
  const invites = invitations?.invitations ?? [];
  const everyone = people.groups.flatMap((g) => g.people);
  s.budget.spend("directory names by id");
  const n = await namedByIds(await s.directory(), [
    ...new Set([
      ...everyone.flatMap((p) => [
        p.accountId,
        ...(p.limitedBy === null ? [] : [p.limitedBy.accountId]),
        ...(p.maker === undefined ? [] : [p.maker]),
        ...(p.person === undefined ? [] : [p.person]),
        ...(p.broughtBy === undefined ? [] : [p.broughtBy]),
      ]),
      ...people.shutOut.flatMap((a) => [
        a.accountId,
        a.maker,
        ...(a.person === undefined ? [] : [a.person]),
      ]),
      ...invites.flatMap((i) => [i.inviteeId, i.invitedBy]),
    ]),
  ]);
  // A person's agent is held at every request to what its person may do (githost#648): who that is, for an invitation.
  const heldTo = (id: number): string | null => {
    const g = isAgentId(id) ? n.agents.get(id) : undefined;
    return g !== undefined && g.ownerType === "User" ? g.owner : null;
  };
  const named = (
    id: number,
  ): { login: string; type: "User" | "Bot" } | undefined => {
    if (!isAgentId(id)) {
      const a = n.accounts.get(id);
      return a === undefined ? undefined : { login: a.login, type: "User" };
    }
    const a = n.agents.get(id);
    return a === undefined ? undefined : { login: a.login, type: "Bot" };
  };
  /** Only a person: an organization that owns an agent is in the agent's own name already. */
  const personNamed = (id: number | undefined): Collaborator["person"] =>
    id !== undefined && n.accounts.get(id)?.type === "User"
      ? (named(id) ?? null)
      : null;
  // A retired agent reaches nothing again, and its rows here go in pages: never shown.
  const retired = (id: number): boolean =>
    n.agents.get(id)?.retiredAt !== undefined;
  const collaboratorOf = (p: Tenant.Reach.Person): Collaborator[] => {
    const who = named(p.accountId);
    const source = p.sources.find((x) => x.kind === "direct");
    const maker = p.maker === undefined ? undefined : named(p.maker);
    return who === undefined || retired(p.accountId)
      ? []
      : [
          {
            login: who.login,
            type: who.type,
            maker: maker ?? null,
            person: personNamed(p.person),
            broughtBy:
              p.broughtBy === undefined
                ? null
                : (named(p.broughtBy)?.login ??
                  `account ${String(p.broughtBy)}`),
            permission:
              PERMISSION[
                source?.role ?? p.sources[0]?.role ?? p.role ?? "read"
              ],
            acts: p.role === null ? null : PERMISSION[p.role],
            given: source !== undefined,
            sources: p.sources.map(sourceOf),
            refPatterns: p.refs === null ? null : [...p.refs],
            paths: p.paths === null ? null : [...p.paths],
            lifted: liftedBy(p.sources),
            // An agent's owner ranking below its grant caps it (null: the owner has no role).
            limitedBy:
              p.limitedBy === null
                ? null
                : {
                    login:
                      named(p.limitedBy.accountId)?.login ??
                      `account ${String(p.limitedBy.accountId)}`,
                    type: isAgentId(p.limitedBy.accountId) ? "Bot" : "User",
                    permission:
                      p.limitedBy.role === null
                        ? null
                        : PERMISSION[p.limitedBy.role],
                  },
          },
        ];
  };
  const granted = new Set((repoTeams?.teams ?? []).map((t) => t.slug));
  return {
    groups: people.groups.flatMap((g): AccessGroup[] => {
      const key: GroupKey = g.role ?? "none";
      const collaborators = g.people.flatMap(collaboratorOf);
      return collaborators.length === 0 && g.next === null
        ? []
        : [
            {
              key,
              title: GROUP_TITLE[key],
              collaborators,
              next: g.next,
              // Less any this page leaves out (collaboratorOf).
              total:
                g.total === null
                  ? undefined
                  : g.total - (g.people.length - collaborators.length),
            },
          ];
    }),
    everywhere: people.everywhere,
    writers: people.writers,
    shutOut: people.shutOut.flatMap((a) => {
      const who = named(a.accountId);
      return who === undefined || retired(a.accountId)
        ? []
        : [
            {
              login: who.login,
              maker: named(a.maker) ?? {
                login: `account ${String(a.maker)}`,
                type: isAgentId(a.maker) ? "Bot" : "User",
              },
              person: personNamed(a.person),
            },
          ];
    }),
    invites: invites.flatMap((i): AccessInvite[] => {
      const who = named(i.inviteeId);
      return who === undefined || i.role === "member" || i.role === "owner"
        ? []
        : [
            {
              id: i.inviteId,
              login: who.login,
              type: who.type,
              permission: PERMISSION[i.role],
              inviter: named(i.invitedBy)?.login ?? null,
              createdAt: i.createdAt,
              expiresAt: i.expiresAt,
              heldTo: heldTo(i.inviteeId),
              personRole: i.personRole,
            },
          ];
    }),
    invitesMore: invitations?.more ?? false,
    invitesUnread: invitations === null,
    // The repository's teams, which its maintainers and admins read.
    teams: (repoTeams?.teams ?? []).map((t) => ({
      slug: t.slug,
      name: t.name,
      permission: PERMISSION[t.role],
    })),
    orgTeams:
      orgTeams === null
        ? null
        : orgTeams.teams
            .filter((t) => !granted.has(t.slug))
            .map((t) => ({ slug: t.slug, name: t.name })),
    orgId: orgTeams === null ? null : tenantOf(r).tenantId,
    orgTeamsMore: orgTeams !== null && orgTeams.next !== null,
    orgOwner:
      orgTeams !== null &&
      which !== null &&
      s.viewerId !== null &&
      which.owners.includes(s.viewerId),
    hidden: repoTeams === null,
  };
}

/** The agent `login`, to be given access. */
async function agentToAdd(
  s: Services,
  login: string,
): Promise<{ readonly id: number; readonly heldTo: string | null }> {
  const dir = await s.directory();
  s.budget.spend("directory account by login");
  const agent = (await agentsByLogins(dir, [login])).get(login.toLowerCase());
  if (agent === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `there's no user or agent ${login}`,
    });
  return {
    id: agent.id,
    heldTo: agent.ownerType === "User" ? agent.owner : null,
  };
}

/** A direct grant as a form showed it. */
export interface GrantSeen {
  readonly role: Permission;
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

/**
 * Gives `login` the role `permission` (writes limited to `limits`' refs and paths, null: every
 * one). The grant is replaced whole, so a limit left out is lifted. A member of the
 * organization that owns it, an agent of its owner's or the viewer's, and anyone already holding a direct grant are
 * granted at once; anybody else is invited, with the limits. `was`
 * is the grant the form showed, null for none: what it left alone stays as stored, and the Tenant
 * refuses (409) what someone else changed meanwhile. Invited, the answer is whose access holds it, as an
 * AccessInvite's `heldTo`.
 */
export async function grantAccess(
  s: Services,
  r: FoundRepo,
  login: string,
  permission: Permission,
  limits: {
    readonly refs: readonly string[] | null;
    readonly paths: readonly string[] | null;
  },
  was: GrantSeen | null,
): Promise<"granted" | { readonly heldTo: string | null }> {
  const { id, heldTo } = login.includes("/")
    ? await agentToAdd(s, login)
    : { id: await accountIdOf(s, login), heldTo: null };
  const role = ROLE[permission];
  return onTenant(s, async (t) => {
    s.budget.spend("tenant put access");
    try {
      await Tenant.putAccess(t, tenantOf(r), r.repoId, id, {
        role,
        ...limits,
        was: was === null ? null : { ...was, role: ROLE[was.role] },
      });
      return "granted";
    } catch (e) {
      // Somebody from outside the organization, or another owner's agent, with nothing here yet comes in when they
      // accept (githost#648, githost#1064). The Tenant decides who that is, for the API too. Two calls, then, not one.
      if (!(e instanceof HttpError) || e.type !== "invite-them") throw e;
    }
    s.budget.spend("tenant create invitation");
    // The invitation carries the limits, which the grant takes on accepting.
    await Tenant.createInvitation(t, tenantOf(r), {
      kind: "repo",
      repoId: r.repoId,
      inviteeId: id,
      role,
      ...limits,
    });
    return { heldTo };
  });
}

/**
 * `login` as they reach the repository now, or null when nothing lets them in: for the page once their own role is
 * taken away, where the list it read may not have everybody. 2 subrequests: their id, then the Tenant's people by that login,
 * whose first page always has the very login asked for.
 */
export async function reachesNow(
  s: Services,
  r: FoundRepo,
  login: string,
): Promise<Reaching | null> {
  const id = await accountIdOf(s, login);
  const a = await onTenant(s, (t) => {
    s.budget.spend("tenant people");
    return Tenant.peopleByRole(t, tenantOf(r), {
      repoId: r.repoId,
      role: undefined,
      after: null,
      limit: 1,
      find: login,
    });
  });
  const p = a.groups.flatMap((g) => g.people).find((x) => x.accountId === id);
  return p === undefined
    ? null
    : {
        login,
        type: isAgentId(id) ? "Bot" : "User",
        sources: p.sources.map(sourceOf),
      };
}

/** Takes `login`'s direct grant away. */
export async function removeAccess(
  s: Services,
  r: FoundRepo,
  login: string,
): Promise<void> {
  const id = await accountIdOf(s, login);
  await onTenant(s, (t) => {
    s.budget.spend("tenant delete access");
    return Tenant.deleteAccess(t, tenantOf(r), r.repoId, id);
  });
}

/** Takes the viewer's own direct grant away: they leave the repository. */
export async function leaveRepo(
  s: Services,
  r: FoundRepo,
  viewer: number,
): Promise<void> {
  await onTenant(s, (t) => {
    s.budget.spend("tenant delete access");
    return Tenant.deleteAccess(t, tenantOf(r), r.repoId, viewer);
  });
}

/** Withdraws the invitation `inviteId`. */
export async function cancelInvitation(
  s: Services,
  r: FoundRepo,
  inviteId: number,
): Promise<void> {
  await onTenant(s, (t) => {
    s.budget.spend("tenant delete invitation");
    return Tenant.deleteInvitation(t, tenantOf(r), inviteId);
  });
}

/** The org team `slug`'s id; a 422 naming it when the org has none. */
async function teamId(
  s: Services,
  r: FoundRepo,
  slug: string,
): Promise<number> {
  const a = await onTenant(s, (t) => {
    s.budget.spend("tenant teams which");
    return Tenant.teamsWhich(t, tenantOf(r), { slugs: [slug] });
  });
  const id = a.teams.find((x) => x.slug === slug)?.teamId;
  if (id === undefined)
    throw new HttpError({
      status: 422,
      type: "not-found",
      message: `there's no team ${slug}`,
    });
  return id;
}

/** Grants the org team `slug` the role `permission` on the repository. */
export async function grantTeam(
  s: Services,
  r: FoundRepo,
  slug: string,
  permission: Permission,
): Promise<void> {
  const id = await teamId(s, r, slug);
  await onTenant(s, (t) => {
    s.budget.spend("tenant put team grant");
    return Tenant.putTeamGrant(t, tenantOf(r), id, r.repoId, {
      role: ROLE[permission],
      refs: null,
      paths: null,
    });
  });
}

/** Takes the org team `slug`'s grant away. */
export async function removeTeam(
  s: Services,
  r: FoundRepo,
  slug: string,
): Promise<void> {
  const id = await teamId(s, r, slug);
  await onTenant(s, (t) => {
    s.budget.spend("tenant delete team grant");
    return Tenant.deleteTeamGrant(t, tenantOf(r), id, r.repoId);
  });
}
