// An owner's side of its Projects (docs/contributing/projects.md): who someone is
// to the owner, which a Project asks to decide its roles, and making a Project, numbered in the
// directory and then constructed. The Project decides everything after that.
import * as DirectoryProjects from "@githost/directory/projects";
import { isAgentId } from "@githost/directory/read";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type { Principal as ClaimsPrincipal } from "@githost/lib/claims";
import * as Audit from "@githost/lib/audit";
import { keysNewIn, refusalOf } from "@githost/lib/keys-written";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as ProjectsClient from "../../projects/projects-client.ts";
import * as Projects from "../../projects/projects.ts";
import { underMcp } from "../../projects/projects-routes.ts";
import * as BlocksSql from "../blocks/blocks-sql.ts";
import * as AccessSetSql from "../reach/access-set-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";

/**
 * The level of GitHub's org-wide `organization_projects` an agent's token leaves it: its own full credential
 * leaves everything its standing gives (githost#734). Org-wide: a token's repositories don't narrow it.
 */
const orgProjects = (p: ClaimsPrincipal): "read" | "write" | undefined =>
  p.token === null ? "write" : p.token.scopes["organization_projects"];

/**
 * Whether an agent is the org's: the org's own (it owns the agent) or inside it (its chain, roles
 * and token, isInside).
 */
const orgAgent = (access: Tenant.ContextAccess, p: ClaimsPrincipal): boolean =>
  p.kind === "agent" &&
  (p.owner === access.context.entity.tenantId ||
    TenantAuth.isInside(access, p));

/**
 * The caller's standing here, as this Tenant judges its own people: a person's Tenant counts them and
 * their agents as its owner; an org's owners own it and its members are members. An org's agent
 * (orgAgent) stands as a member would, within its token's `organization_projects`, if it has one: write
 * a member (an owner, with the org's owner rights: TenantAuth.ownsAsAgent), read a reader (read only,
 * whatever the base role). Without it, one the org owns is still a reader; another is outside. Anyone else is outside.
 */
function standing(access: Tenant.ContextAccess): Projects.ProjectStanding {
  const p = TenantAuth.principalOf(access);
  const held = standingHeld(access, p);
  if (p.kind === "agent" || p.token === null || held === "outside") return held;
  // A person on a fine-grained token stands by its Projects permission, as on GitHub: write keeps
  // the standing, read reads, and without it they stand outside.
  const level = tokenProjects(access, p);
  if (level === "write") return held;
  if (level === "read") return held === "owner" ? "owner-reader" : "reader";
  return "outside";
}

/**
 * What a person's fine-grained token gives here: its organization_projects at an org. GitHub has no
 * user permission for Projects, so at a person's own Tenant it gives none.
 */
const tokenProjects = (
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): "read" | "write" | undefined =>
  access.context.entity.kind === "User"
    ? undefined
    : p.token?.scopes["organization_projects"];

/**
 * The cap on what a collaborator's role gives the caller: a fine-grained token,
 * by their Projects permission ("none" without it); null for a full credential.
 */
function collaboratorCap(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): Projects.StandingAnswer["cap"] {
  if (p.kind === "agent")
    return p.token === null ? null : (orgProjects(p) ?? "none");
  return p.token === null ? null : (tokenProjects(access, p) ?? "none");
}

/** GET /projects/standing: the caller's standing, and what a Project may give them besides (Projects.ListStanding). */
function listStanding(access: Tenant.ContextAccess): Projects.ListStanding {
  const p = TenantAuth.principalOf(access);
  const held = standing(access);
  if (
    held === "owner" ||
    held === "owner-reader" ||
    collaboratorCap(access, p) === "none"
  )
    return { standing: held, teams: [], named: null };
  return {
    standing: held,
    // An agent is never given a role through a team, nobody outside is in one, and a person's Tenant has none
    // (standingWith).
    teams:
      held === "outside" ||
      p.kind === "agent" ||
      access.context.entity.kind !== "Organization"
        ? []
        : ReachSql.teamsStanding(access.context.sql, p.id),
    named: { accountId: p.id, since: rolesEndedAt(access.context, p) },
  };
}

/** Who an act of this account's is judged by: itself, whose agent it is, and whoever made it. */
const answersTo = (account: {
  readonly id: number;
  readonly owner: number | null;
  readonly chain: readonly number[];
}): number[] => [
  ...new Set([
    account.id,
    ...(account.owner === null ? [] : [account.owner]),
    ...account.chain,
  ]),
];

/** The standing the caller's account holds here, before a person's token narrows it. */
function standingHeld(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): Projects.ProjectStanding {
  const kind = access.context.entity.kind;
  if (TenantAuth.isOwner(access, p)) return "owner";
  // Blocked, or answering to somebody who is: a stranger here, an agent an owner made a member included.
  if (BlocksSql.anyBlocked(access.context.sql, answersTo(p))) return "outside";
  if (kind !== "User" && p.kind === "agent") {
    if (!orgAgent(access, p)) return "outside";
    const level = orgProjects(p);
    if (level === "write")
      return TenantAuth.ownsAsAgent(access, p) ? "owner" : "member";
    // The org's own agents read its Projects by default, as its members do: they're
    // part of the org. Write stays explicit, and so does a person's agent working inside it.
    if (level === "read" || p.owner === access.context.entity.tenantId)
      return "reader";
    return "outside";
  }
  if (!TenantAuth.isInside(access, p)) return "outside";
  return kind === "User" ? "owner" : "member";
}

/**
 * When what a Project gave an account by name stopped counting (Projects.StandingAnswer.rolesEndedAt). A
 * person's agent answers to them and to the agents above it, so it loses its roles with any of those. The
 * organization's own agent stays when the person who made it leaves, and goes with an agent above it.
 */
function rolesEndedAt(
  { sql, entity }: Tenant.Context,
  account: {
    readonly id: number;
    readonly owner: number | null;
    readonly chain: readonly number[];
  },
): number {
  const { id, owner, chain } = account;
  if (BlocksSql.anyBlocked(sql, answersTo(account)))
    return Projects.ROLES_BLOCKED;
  if (owner === null) return ReachSql.lastLeft(sql, [id]);
  return ReachSql.lastLeft(
    sql,
    owner === entity.tenantId
      ? [id, ...chain.filter(isAgentId)]
      : answersTo(account),
  );
}

/**
 * POST /projects/roles-ended (repo, for a Project showing who it's shared with): of `accountIds`, those whose
 * named roles ended here, and when. An agent's makers are as this Tenant knows them.
 */
function rolesEnded(
  context: Tenant.Context,
  accountIds: readonly number[],
): Projects.RolesEndedAnswer {
  countItems(accountIds.length);
  return {
    ended: accountIds.flatMap((accountId) => {
      const lineage = isAgentId(accountId)
        ? AccessSetSql.selectLineage(context.sql, accountId)
        : undefined;
      const at = rolesEndedAt(context, {
        id: accountId,
        owner:
          lineage?.ownerId ??
          (isAgentId(accountId)
            ? (ReachSql.selectAgentHome(context.sql, accountId) ?? null)
            : null),
        chain: lineage?.chain ?? [],
      });
      return at === 0 ? [] : [{ accountId, at }];
    }),
  };
}

/**
 * POST /projects/standing: the caller's standing, the cap on a collaborator's role (collaboratorCap),
 * and which of `repos` (a Project's items'
 * repositories) the caller reads here, as GET /reach/role judges it: an agent's chain, grant and token
 * narrow it; a public one for anyone, signed out too. A repository that isn't this Tenant's isn't
 * read here. A Project redacts an item whose repository isn't in it. And which of `teams`, the
 * Project's own (≤ MAX_TEAM_COLLABORATORS), the caller is in, as a person. No subrequests.
 */
function standingWith(
  access: Tenant.ContextAccess,
  ask: { readonly repos: readonly number[]; readonly teams: readonly number[] },
): Projects.StandingAnswer {
  const { repos, teams } = ask;
  if (repos.length > Projects.MAX_STANDING_REPOS)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `at most ${String(Projects.MAX_STANDING_REPOS)} repositories`,
    });
  if (teams.length > Projects.MAX_TEAM_COLLABORATORS)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `at most ${String(Projects.MAX_TEAM_COLLABORATORS)} teams`,
    });
  const read = ReachSql.rankOf("read");
  const unique = [...new Set(repos)];
  // A principal bare, or under mcp's projects claim on its seal: principalOf reads either. Any other
  // service's claim is a stranger's here, since the route is open to one.
  if (!TenantAuth.isPrincipal(access) && underMcp(access.opened) === undefined)
    return {
      standing: "outside",
      cap: null,
      membersOnly: null,
      unasked: [],
      teams: [],
      rolesEndedAt: 0,
      readable: unique.filter(
        (id) => ReachSql.publicRankOn(access.context.sql, id) >= read,
      ),
    };
  const p = TenantAuth.principalOf(access);
  const held = standing(access);
  return {
    standing: held,
    cap: collaboratorCap(access, p),
    membersOnly: held === "outside" ? TenantAuth.membersOnly(access, p) : null,
    unasked: [],
    // An owner's say is theirs whatever they were given by name, so nothing of it is read for them.
    rolesEndedAt: held === "owner" ? 0 : rolesEndedAt(access.context, p),
    // Which of the Project's teams the caller is in: a person inside an organization only. An agent
    // is never given a role through a team, and a person's Tenant has none.
    teams:
      teams.length === 0 ||
      p.kind === "agent" ||
      access.context.entity.kind !== "Organization" ||
      held === "outside"
        ? []
        : ReachSql.teamsAmong(access.context.sql, p.id, teams),
    readable: unique.filter(
      (id) =>
        TenantAuth.rankWithin(access, p, id, { public: true, direct: true }) >=
        read,
    ),
  };
}

/** POST /projects's body: the title, and the owner's login as the front named it. */
interface ProjectMake {
  readonly title: string;
  readonly ownerLogin: string;
  /** A copy's template (copyProjectV2), passed to the new Project, which reads and checks it. */
  readonly template: unknown;
}

/**
 * createProjectV2: anyone inside (an org's members, as GitHub lets them by default; an org's agent
 * with organization_projects:write). The Project is the owner's; the caller is its creator. The directory
 * numbers it (1), then the Project is made (1); if that fails, the number's row goes again (1).
 */
async function create(
  access: Tenant.ContextAccess,
  make: ProjectMake,
): Promise<Projects.ProjectVal> {
  const p = TenantAuth.principalOf(access);
  const s = standing(access);
  if (s === "outside") return TenantAuth.notFound();
  if (s === "reader" || s === "owner-reader")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "This credential only reads the organization's Projects: making one takes organization_projects:write",
    });
  const title = make.title.trim();
  if (title === "" || title.length > 256)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "title must be 1 to 256 characters",
    });
  const { env, entity, directory } = access.context;
  // The title alone: a copy's other words were in the Project it's of.
  const keys = keysNewIn([{ where: "its title", now: title }]);
  if (keys !== undefined)
    throw await refusalOf(
      env.CredentialLeakedQueue,
      {
        what: "this Project",
        place: "a Project",
        by: Audit.actorOf(access.opened),
      },
      keys,
    );
  const writer = {
    reads: directory,
    expected: DIRECTORY_MIGRATIONS,
  };
  const claimed = await DirectoryProjects.claimProject(writer, {
    ownerId: entity.tenantId,
    title,
    makerId: p.kind === "agent" ? p.id : undefined,
    // Its base role as it's made (projects-sql.ts insertProject): an organization's members write.
    membersRead: entity.kind === "Organization",
  });
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "projects", for: p.id },
    rid: crypto.randomUUID(),
  });
  try {
    return await ProjectsClient.create(
      { ProjectDomain: env.ProjectDomain, token },
      {
        id: claimed.id,
        ownerId: entity.tenantId,
        ownerLogin: make.ownerLogin,
        ownerType: entity.kind,
        number: claimed.number,
        title,
        creator: {
          id: p.id,
          login: p.login,
          type: p.kind === "agent" ? "Bot" : "User",
        },
        // As it came: the new Project parses and checks it (projects-parse.ts template).
        template: make.template as Projects.ProjectTemplate | null,
      },
    );
  } catch (error) {
    await DirectoryProjects.releaseProject(writer, claimed.id);
    throw error;
  }
}

export type { ProjectMake };
export { create, listStanding, rolesEnded, standingWith };
