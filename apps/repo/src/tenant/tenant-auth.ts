// Who may call a Tenant route, from the claims verified at its edge. A route either takes service
// claims (requireService, by issuer and purpose) or a principal's seal, and a principal's authority
// here comes from this Tenant's own rows: the person whose Tenant it is, an org's owners and
// members, a repository's admins by the one rule. Site administration isn't sealed: an admin's
// action on repo's state arrives as auth's service claim for purpose `admin`.
import type { Principal as ClaimsPrincipal } from "@githost/lib/claims";
import { actorOfClaims } from "@githost/lib/audit";
import type * as Directory from "./directory/directory.ts";
import * as DirectorySql from "./directory/directory-sql.ts";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../repo/mint.ts";
import { noStanding } from "./reach/agent-standing.ts";
import * as ReachSql from "./reach/reach-sql.ts";
import type * as Reach from "./reach/reach.ts";
import * as TenantClient from "./tenant-client.ts";
import type * as Tenant from "./tenant.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const forbidden = (message: string): never => {
  throw new HttpError({ status: 403, type: "forbidden", message });
};

/**
 * The principal the request's seal names, bare or under a service claim `on` it (the route table
 * decides which issuers may carry one), or 401.
 */
function principalOf(access: Tenant.ContextAccess): ClaimsPrincipal {
  const opened = access.opened?.claims;
  const c =
    opened?.kind === "service" && opened.acting.kind === "on"
      ? opened.acting.claims
      : opened;
  if (c === undefined || (c.kind !== "user" && c.kind !== "agent"))
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "This route takes a principal's seal",
    });
  return c;
}

/** S(auth, remove): the account auth is removing, which nobody ever used; undefined on any other claim. */
function removedId(access: Tenant.ContextAccess): number | undefined {
  const o = access.opened;
  return o?.iss === "auth" &&
    o.claims.kind === "service" &&
    o.claims.purpose === "remove" &&
    o.claims.acting.kind === "for"
    ? o.claims.acting.id
    : undefined;
}

/** S(api, codespaces-start), S(auth, repo-stands), S(auth, session), S(auth, answer-kept), S(auth, codespaces-claude) or S(repo, authorize): the agent the claim is for. */
function claimedAgentId(access: Tenant.ContextAccess): number {
  const o = access.opened;
  if (
    o?.claims.kind === "service" &&
    (o.claims.purpose === "codespaces-start" ||
      o.claims.purpose === "repo-stands" ||
      o.claims.purpose === "codespaces-claude" ||
      o.claims.purpose === "session" ||
      o.claims.purpose === "answer-kept" ||
      o.claims.purpose === "authorize") &&
    o.claims.acting.kind === "for"
  )
    return o.claims.acting.id;
  throw new HttpError({
    status: 401,
    type: "unauthenticated",
    message: "This route takes a claim for an agent",
  });
}

/** Whether the claims are a principal's (a route that also takes service claims branches on it). */
function isPrincipal(access: Tenant.ContextAccess): boolean {
  const c = access.opened?.claims;
  return c !== undefined && (c.kind === "user" || c.kind === "agent");
}

/**
 * Whether the caller is a principal, by its own seal or through a service acting on it (mcp's tools):
 * principalOf answers for both. False for a service on its own business, as auth's lists are.
 */
function actsAsPrincipal(access: Tenant.ContextAccess): boolean {
  const c = access.opened?.claims;
  return (
    isPrincipal(access) || (c?.kind === "service" && c.acting.kind === "on")
  );
}

/**
 * Whether githost's own object asks, for itself or acting for someone: service claims not on a
 * principal's seal. Anonymous, a principal's own seal and a front acting on one are not.
 */
function isGithost(access: Tenant.ContextAccess): boolean {
  const c = access.opened?.claims;
  return c?.kind === "service" && c.acting.kind !== "on";
}

/**
 * S(api, admin) or S(web, admin): a site administrator, whom that front has asked auth about, acting
 * on an org's people and teams as an owner would (main counted a site administrator as every org's
 * owner). Only the routes that list it in their table take it, and web's only names an owner where
 * none can act, and has a Tenant tell the directory who its owners are.
 */
function isSiteAdmin(access: Tenant.ContextAccess): boolean {
  const o = access.opened;
  return (
    o !== undefined &&
    (o.iss === "api" || o.iss === "web") &&
    o.claims.kind === "service" &&
    o.claims.purpose === "admin"
  );
}

/**
 * Whether a site administrator makes a change here that nothing else would let them make: not one of its owners,
 * nor, for a change to `repoId`'s access, an administrator of that repository. What the audit log marks and the
 * owners are told of (githost#766): an owner who also runs the site does an owner's work here, and nobody is told
 * of that. A caller that names no repository is judged as the owner alone, so it tells too often and never too little.
 */
function onlyAsSiteAdmin(
  access: Tenant.ContextAccess,
  repoId: number | undefined,
): boolean {
  if (!isSiteAdmin(access)) return false;
  const id = actorOfClaims(access.opened?.claims).by?.id;
  if (id === undefined) return true;
  const { entity, sql } = access.context;
  if (
    entity.kind === "User"
      ? id === entity.tenantId
      : ReachSql.selectMember(sql, id)?.role === "owner"
  )
    return false;
  return (
    repoId === undefined ||
    ReachSql.chainRankOn(sql, repoId, [id], { public: false, direct: true }) <
      ReachSql.rankOf("admin")
  );
}

/** A change only an owner makes: an owner's own (requireOwner's write), or a site administrator's. */
function requireOwnerOrAdmin(access: Tenant.ContextAccess): void {
  if (!isSiteAdmin(access)) requireOwner(access, "write");
}

/** A read of the org's people and teams: anyone inside it (requireInside), or a site administrator. */
function requireInsideOrAdmin(access: Tenant.ContextAccess): void {
  if (!isSiteAdmin(access)) requireInside(access);
}

/**
 * The person whose Tenant this is, or an owner of the org whose Tenant it is. A person's connector
 * acts as them (its id is theirs), here as it already does in an org's member rows; what it may
 * change is held apart by requireFullCredential. No route makes an agent an org's owner (only a
 * person owns one), so an agent with an owner's row holds one from before that rule or a restore:
 * it's an owner only as far as ownsAsAgent says too, never by the row alone.
 */
function isOwner(access: Tenant.ContextAccess, p: ClaimsPrincipal): boolean {
  const t = access.context.entity;
  if (t.kind === "User") return p.kind !== "agent" && p.id === t.tenantId;
  if (ReachSql.selectMember(access.context.sql, p.id)?.role !== "owner")
    return false;
  return p.kind !== "agent" || ownsAsAgent(access, p);
}

/**
 * Whether an agent may act with an org's owner rights: it holds admin on every repository and its token gives
 * `administration: write` there, as the org's other admin acts judge them, and it's
 * capped by its people as its roles are: its person, when a person owns it, and every person in its
 * chain are the org's owners, and there is at least one. A maker who is only a member makes no
 * owner (githost#133).
 */
function ownsAsAgent(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): boolean {
  if (refusalWithin(access, p, null, "administration", "write") !== null)
    return false;
  const { sql, entity } = access.context;
  const people = [
    ...(p.owner === null || p.owner === entity.tenantId ? [] : [p.owner]),
    ...p.chain,
  ].filter((id) => !isAgentId(id));
  return (
    people.length > 0 &&
    people.every((id) => ReachSql.selectMember(sql, id)?.role === "owner")
  );
}

/**
 * The owner, or any member of the org: who may read the Tenant's people and teams, a member's view, on a
 * credential for every repository. An agent is inside while an owner has made it, or an agent above it, a
 * member; without that, another owner's agent is a collaborator, outside like any other, and the org's own is
 * inside only while it has "all of" the org's repositories, so one working in some doesn't read who's here.
 * Every person a member's agent answers to must be a member too; the person at the top of an org's own
 * agent's chain needn't be (#64, githost#734). Read at the call from this Tenant's rows, never cached.
 */
function isInside(access: Tenant.ContextAccess, p: ClaimsPrincipal): boolean {
  if (isOwner(access, p)) return true;
  const t = access.context.entity;
  if (t.kind === "User") return p.kind === "agent" && p.owner === t.tenantId;
  const { sql } = access.context;
  const member = (id: number): boolean =>
    ReachSql.selectMember(sql, id) !== undefined;
  if (p.kind !== "agent") return member(p.id);
  if (reposWithin(p) !== null) return false;
  const madeMember = [p.id, ...p.chain].some(
    (id) => isAgentId(id) && member(id),
  );
  if (p.owner === t.tenantId)
    return (
      madeMember || refusalWithin(access, p, null, "metadata", "read") === null
    );
  return madeMember && peopleOf(p).every(member);
}

/** Whom an agent answers to: its owner, and any person in its chain. */
const peopleOf = (p: ClaimsPrincipal): readonly number[] => [
  ...(p.owner === null ? [] : [p.owner]),
  ...p.chain.filter((id) => !isAgentId(id)),
];

/**
 * Why an agent outside the org is outside, where making it a member would change that and it may know so:
 * the org's own, or one whose people are all members. Null for anyone else, who hears what a stranger does,
 * and for one on a token for some repositories, which stays outside whatever it's made.
 */
function membersOnly(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): string | null {
  const { sql, entity } = access.context;
  if (
    p.kind !== "agent" ||
    p.owner === null ||
    entity.kind !== "Organization" ||
    reposWithin(p) !== null ||
    isInside(access, p)
  )
    return null;
  if (
    p.owner !== entity.tenantId &&
    !peopleOf(p).every((id) => ReachSql.selectMember(sql, id) !== undefined)
  )
    return null;
  const org = DirectorySql.selectAccount(sql, entity.tenantId)?.login;
  if (org === undefined) return null;
  return (
    `Only ${org}'s members can see this. An owner of ${org} can make ${p.login} a member: ` +
    `${access.context.env.PUBLIC_ORIGIN}/orgs/${encodeURIComponent(org)}/people`
  );
}

/**
 * Whether a refusal may say what it takes to someone who can't do it: whoever is inside, and an agent that hears
 * why it's outside (membersOnly). What only an owner may do says so to it at once: being made a member first
 * wouldn't help. Anyone else gets a stranger's 404.
 */
const mayKnow = (access: Tenant.ContextAccess, p: ClaimsPrincipal): boolean =>
  isInside(access, p) || membersOnly(access, p) !== null;

/** The refusal of someone who isn't inside: a stranger's 404, or why, where membersOnly may say it. */
function refuseOutside(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): never {
  const message = membersOnly(access, p);
  if (message === null) return notFound();
  throw new HttpError({ status: 403, type: "members-only", message });
}

/**
 * How a principal inside stands here: "owner" as isOwner judges it, else "member". What the
 * members routes tell a caller of itself, so rest needn't find an agent among the member rows.
 */
function standingOf(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): "owner" | "member" {
  return isOwner(access, p) ? "owner" : "member";
}

/**
 * What a principal's token leaves it on one repository (or, `repoId` null, org-wide): the repository in
 * its list and `permission` at `level` in its scopes, as can() bounds a repository's own routes. An
 * org-wide route takes a token for every repository, and of an agent "all of" them, at the role asked
 * for (allOfNeeded). On one repository an agent passes whatever it holds there, so a caller judges its
 * rank too. 404 where the repository is outside the token (as can() answers), 403 for a missing permission.
 */
function requireWithin(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
  repoId: number | null,
  permission: string,
  level: "read" | "write",
): void {
  const refused = refusalWithin(access, p, repoId, permission, level);
  if (refused !== null) throw refused;
}

/**
 * The rank "all of" an account's repositories has to give an agent before that agent acts for the
 * account: admin to administer it, write to change anything else, read to read.
 */
function allOfNeeded(permission: string, level: "read" | "write"): number {
  if (level === "read") return ReachSql.rankOf("read");
  return ReachSql.rankOf(permission === "administration" ? "admin" : "write");
}

/** requireWithin's refusal, or null where the token and an agent's roles allow it. */
function refusalWithin(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
  repoId: number | null,
  permission: string,
  level: "read" | "write",
): HttpError | null {
  const { token } = p;
  // An agent stands for the account only while it holds "all of" its repositories, at a role that would allow
  // as much; on one repository its role decides, which each caller asks (githost#609).
  const outside =
    (p.kind === "agent" &&
      repoId === null &&
      ReachSql.heldAll(access.context.sql, p.id) <
        allOfNeeded(permission, level)) ||
    (token !== null &&
      token.repos !== "all" &&
      (repoId === null || !token.repos.includes(repoId)));
  if (outside)
    return repoId === null
      ? new HttpError({
          status: 403,
          type: "forbidden",
          message:
            "An org-wide change takes a token and access for every repository",
        })
      : new HttpError({
          status: 404,
          type: "not-found",
          message: "Not Found",
        });
  // Metadata read comes with reaching a repository, whatever the scopes name, as repo's can()
  // (actions.ts, `token: []`) and GitHub hold it. Org-wide (`repoId` null) that means lists of
  // "all", the only ones the check above lets by: an agent that reads every repository
  // reads every one's metadata, so it's inside as isInside says (#64).
  if (permission === "metadata" && level === "read") return null;
  if (token === null) return null;
  const has = token.scopes[permission];
  return has === undefined || (level === "write" && has !== "write")
    ? new HttpError({
        status: 403,
        type: "forbidden",
        message: "This token lacks " + permission + ":" + level,
      })
    : null;
}

/** The repositories a principal's token leaves it: null for any. An agent's are those it has a role on, which each caller ranks. */
const reposWithin = (p: ClaimsPrincipal): readonly number[] | null =>
  p.token === null || p.token.repos === "all" ? null : p.token.repos;

/**
 * An invitation is answered on a person's own credential: never an agent (its owner answers for
 * it) and never a fine-grained token, which is narrowed to repositories and can't take on a
 * membership or a grant beyond them. 403 otherwise.
 */
function requireOwnCredential(p: ClaimsPrincipal): void {
  if (p.kind === "agent" || p.token !== null)
    forbidden(
      "An invitation is answered by a person signed in, not by an agent or a token",
    );
}

/**
 * A principal's rank on a repository as a read of it judges: the least over it and its chain, and
 * 0 where its token doesn't reach the repository's metadata (as can() reads a
 * repository's routes). `public` counts a public repository as read; `direct` counts direct grants.
 */
function rankWithin(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
  repoId: number,
  opts: { readonly public: boolean; readonly direct: boolean },
): number {
  if (refusalWithin(access, p, repoId, "metadata", "read") !== null) return 0;
  return ReachSql.chainRankOn(
    access.context.sql,
    repoId,
    [p.id, ...p.chain],
    opts,
  );
}

/**
 * An owner, or 403 (404 when the principal isn't inside at all, so the Tenant's existence stays
 * private). A change (`write`) is the owner's own act, on a full credential: never a fine-grained
 * token or a connector, as main's fineGrainedWrite refused every org-level write. A read takes a
 * token for every repository, with administration:read.
 */
function requireOwner(
  access: Tenant.ContextAccess,
  level: "read" | "write",
): ClaimsPrincipal {
  const p = principalOf(access);
  if (isOwner(access, p)) {
    if (level === "write") requireFullCredential(p);
    else requireWithin(access, p, null, "administration", "read");
    return p;
  }
  if (!mayKnow(access, p)) return notFound();
  return forbidden("Only an owner may do this");
}

/**
 * An owner's own act that no agent does for them, though it may act as an owner elsewhere
 * (ownsAsAgent): one that holds what agents may use.
 */
function requireOwnerInPerson(access: Tenant.ContextAccess): void {
  if (requireOwner(access, "write").kind === "agent")
    forbidden("Only a person may do this, never an agent");
}

/**
 * Whether a principal maintains team `teamId` here: its own row on that same team says `maintainer`,
 * so a maintainer of one team has nothing over another. A person's row is enough (a row stands only
 * while they're the org's member). An agent holds no such row (putTeamMember refuses one: agents work
 * through grants, never teams) and maintains a team only as ownsAsAgent lets one own: it
 * administers every repository, within its token, and every person it answers to
 * (its person, when a person owns it, and each person in its chain), at least one, maintains that
 * team too or owns the org. So no row makes an agent a maintainer where its people couldn't act so.
 */
function maintainsTeam(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
  teamId: number,
): boolean {
  const { sql, entity } = access.context;
  if (entity.kind !== "Organization") return false;
  const maintains = (id: number): boolean =>
    ReachSql.selectTeamMemberRole(sql, teamId, id) === "maintainer";
  if (p.kind !== "agent") return maintains(p.id);
  if (refusalWithin(access, p, null, "administration", "write") !== null)
    return false;
  const people = [
    ...(p.owner === null || p.owner === entity.tenantId ? [] : [p.owner]),
    ...p.chain,
  ].filter((id) => !isAgentId(id));
  return (
    people.length > 0 &&
    people.every(
      (id) => ReachSql.selectMember(sql, id)?.role === "owner" || maintains(id),
    )
  );
}

/**
 * A change to team `teamId`'s members, their roles or its name: an owner's (requireOwner's write), or
 * a maintainer's of that same team (maintainsTeam), each on their own full credential. Which of the
 * two it is, so a change can ask more of a maintainer. 403 for anyone else inside, 404 outside. Never
 * the team's deletion or its repository grants, which stay requireOwner's.
 */
function requireTeamManager(
  access: Tenant.ContextAccess,
  teamId: number,
): "owner" | "maintainer" {
  const p = principalOf(access);
  if (isOwner(access, p)) {
    requireFullCredential(p);
    return "owner";
  }
  if (maintainsTeam(access, p, teamId)) {
    requireFullCredential(p);
    return "maintainer";
  }
  if (!mayKnow(access, p)) return notFound();
  return forbidden("Only an owner or a maintainer of this team may do this");
}

/**
 * The principal acts on its own full credential: a session or a full token, never a fine-grained
 * token or a connector (main's fineGrainedWrite and connectors' /mcp-only reach). 403 otherwise.
 */
function requireFullCredential(p: ClaimsPrincipal): void {
  if (p.token !== null)
    forbidden(
      "This takes your own full credential, not a fine-grained token or a connector",
    );
}

function requireInside(access: Tenant.ContextAccess): ClaimsPrincipal {
  const p = principalOf(access);
  if (!isInside(access, p)) return refuseOutside(access, p);
  return p;
}

/** A repository admin here by the one rule (an owner is one), or 403/404: a change to its reach. */
function requireRepoAdmin(
  access: Tenant.ContextAccess,
  repoId: number,
): ClaimsPrincipal {
  return requireRepoRole(access, repoId, "admin", "write");
}

/**
 * Why the principal can't give a role on a repository here, or null where it administers it (requireRepoAdmin).
 * One it can't read answers as one that isn't here, whatever its token leaves out.
 */
function notAdministered(
  access: Tenant.ContextAccess,
  repoId: number,
): "not-found" | "not-admin" | null {
  const { sql } = access.context;
  const p = principalOf(access);
  if (
    DirectorySql.selectRepo(sql, repoId) === undefined ||
    (!isOwner(access, p) &&
      rankWithin(access, p, repoId, { public: true, direct: true }) === 0)
  )
    return "not-found";
  try {
    requireRepoAdmin(access, repoId);
    return null;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return error.status === 404 ? "not-found" : "not-admin";
  }
}

/** A read of a repository's grants for its export: a repository admin's, or a site administrator's. */
function requireRepoAdminOrSite(
  access: Tenant.ContextAccess,
  repoId: number,
): void {
  if (!isSiteAdmin(access)) requireRepoAdmin(access, repoId);
}

/** A repository maintainer or admin here by the one rule (an owner is both), or 403/404: a read of its reach. */
function requireRepoMaintainer(
  access: Tenant.ContextAccess,
  repoId: number,
): ClaimsPrincipal {
  return requireRepoRole(access, repoId, "maintain", "read");
}

/**
 * At least `role` on a repository here, or 403/404: within the principal's token
 * (requireWithin, `administration` at `level`), then by the one rule, the lowest over the principal
 * and every link of its chain, as GET /reach/role ranks it (an owner has every role; an agent the
 * org owns is capped by whoever made it).
 */
function requireRepoRole(
  access: Tenant.ContextAccess,
  repoId: number,
  role: Reach.Role,
  level: "read" | "write",
): ClaimsPrincipal {
  const p = principalOf(access);
  requireWithin(access, p, repoId, "administration", level);
  if (isOwner(access, p)) return p;
  const rank = ReachSql.chainRankOn(
    access.context.sql,
    repoId,
    [p.id, ...p.chain],
    { public: true, direct: true },
  );
  if (rank === 0) return notFound();
  if (rank < ReachSql.rankOf(role))
    return forbidden(
      role === "admin"
        ? "Only a repository admin may do this"
        : "Only a repository maintainer or admin may do this",
    );
  return p;
}

/**
 * Who a directory read is for: a principal's seal, bare or under a front's service claim, is that
 * principal with its chain and token; a service acting for an id is Account's own listing,
 * which reads every repository; anyone else (signed out, a job) reads what's public.
 */
function readerOf(access: Tenant.ContextAccess): Directory.Reader {
  const c = access.opened?.claims;
  const sealed =
    c?.kind === "service" && c.acting.kind === "on" ? c.acting.claims : c;
  if (
    sealed !== undefined &&
    (sealed.kind === "user" || sealed.kind === "agent")
  )
    return {
      kind: "account",
      accounts: [sealed.id, ...sealed.chain],
      tokenRepos:
        sealed.token === null || sealed.token.repos === "all"
          ? null
          : sealed.token.repos,
      tokenScopes: sealed.token?.scopes ?? null,
    };
  if (c?.kind === "service" && c.acting.kind === "for") return { kind: "all" };
  return { kind: "public" };
}

/** Whether an agent may act, as its home has it: the version, whether it's ended, and its stop (null: none). */
type HomeStanding = Pick<Reach.StandingAnswer, "version" | "ended" | "stopped">;

/** The standing of an agent homed here, from this Tenant's rows; none (or a denied one) is 403 `no-grant`. */
function heldStanding(
  context: Tenant.Context,
  accountId: number,
): HomeStanding {
  const row = ReachSql.selectStanding(context.sql, accountId);
  if (row === undefined || row.state === "denied") return noStanding();
  return {
    version: row.version,
    ended: row.state === "ended",
    stopped: row.stopped,
  };
}

/**
 * Whether an agent may act, from this Tenant's rows when it's the agent's home, else from the home's
 * `GET /reach/standings/:accountId` (one Tenant → Tenant call, repo's own seal). An agent its home doesn't
 * know, or is denied, is refused, 403 `no-grant`: auth says so of every agent at its construction, so a
 * missing row is never read as leave to act.
 */
async function homeStanding(
  context: Tenant.Context,
  accountId: number,
  homeId: number,
): Promise<HomeStanding> {
  if (homeId === context.entity.tenantId)
    return heldStanding(context, accountId);
  const home: Tenant.Ref = { tenantId: homeId };
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "authorize", for: accountId },
    rid: crypto.randomUUID(),
  });
  try {
    return await TenantClient.agentStanding(
      { TenantDomain: context.env.TenantDomain, token },
      home,
      accountId,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return noStanding();
    throw error;
  }
}

export {
  actsAsPrincipal,
  forbidden,
  heldStanding,
  homeStanding,
  isInside,
  membersOnly,
  standingOf,
  rankWithin,
  reposWithin,
  refusalWithin,
  isOwner,
  maintainsTeam,
  ownsAsAgent,
  isGithost,
  isPrincipal,
  isSiteAdmin,
  onlyAsSiteAdmin,
  notFound,
  principalOf,
  removedId,
  claimedAgentId,
  readerOf,
  requireFullCredential,
  requireInside,
  requireInsideOrAdmin,
  requireOwnCredential,
  requireOwner,
  requireOwnerInPerson,
  requireOwnerOrAdmin,
  notAdministered,
  requireRepoAdmin,
  requireRepoAdminOrSite,
  requireRepoMaintainer,
  requireTeamManager,
  requireWithin,
};
