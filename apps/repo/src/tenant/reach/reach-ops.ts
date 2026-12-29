// The reach aspect's ops: the one rule's answers, and the org's
// membership, teams, base role, grants and invitations, of which this Tenant is the single writer.
// Each write checks its invariant in the same transaction that writes it (last owner, a member must
// be a person, a team member must be an org member, only the invitee accepts), and bumps the epoch
// when it changes a rule input, so every older cached signature misses.
import { failureLine } from "@githost/lib/failure-line";
import * as BlocksSql from "../blocks/blocks-sql.ts";
import * as BlocksTell from "../blocks/blocks-tell.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Principal, Token as ClaimsToken } from "@githost/lib/claims";
import type * as Usage from "../usage/usage.ts";
import * as UsageOps from "../usage/usage-ops.ts";
import { idsOf } from "@githost/lib/creator-path";
import { beyondToken, tokenRole } from "@githost/lib/agent-roles";
import { HttpError } from "@githost/lib/http-error";
import { pastCounting } from "@githost/lib/page-skip";
import { countItems } from "@githost/lib/row-meter-part";
import {
  AGENT_IDS,
  isAgentId,
  MAX_LOOKUP,
  agentNamed,
  agentsByIdsNow,
  actsFor,
  ownersOfAgents,
} from "@githost/directory/read";
import { ownersWhoAct } from "@githost/directory/org-owners";
import { mintRepoSeal } from "../../repo/mint.ts";
import { matchesAny } from "../../repo/patterns.ts";
import type * as Repo from "../../repo/repo.ts";
import type * as Directory from "../directory/directory.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as OrgCodespacesSql from "../org-codespaces/org-codespaces-sql.ts";
import * as TenantClient from "../tenant-client.ts";
import * as TenantAuth from "../tenant-auth.ts";
import * as WaitingActor from "../waiting/waiting-actor.ts";
import type * as Tenant from "../tenant.ts";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "../audit-acts.ts";
import * as Listing from "../listing/listing.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as ViewsOps from "../views/views-ops.ts";
import { isCutOff } from "./agent-standing.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as MadeOps from "./made-ops.ts";
import * as ReachAskersOps from "./reach-askers-ops.ts";
import * as TeamRanksOps from "./team-ranks-ops.ts";
import * as ReachInvitedOps from "./reach-invited-ops.ts";
import * as ReachLoginsOps from "./reach-logins-ops.ts";
import * as OwnersOps from "./owners-ops.ts";
import * as OwnersSql from "./owners-sql.ts";
import * as ReachSql from "./reach-sql.ts";
import * as AccessSetOps from "./access-set-ops.ts";
import * as AccessSetSql from "./access-set-sql.ts";
import * as ReachAgentToldOps from "./reach-agent-told-ops.ts";
import * as ReachPersonToldOps from "./reach-person-told-ops.ts";
import * as ReachToldOps from "./reach-told-ops.ts";
import {
  MAX_BULK_GRANTS,
  type EverywhereAnswer,
  type LosingAnswer,
  type LosingBy,
  type NamedAnswer,
  type NamedBody,
  type WritersBringAnswer,
  type BaseOnlyAnswer,
  type BaseLosses,
  MAX_CHAIN,
  MAX_ROLES_ACCOUNTS,
  MAX_ROLES_REPOS,
  MAX_OPENS,
  MAX_WHICH,
  MAX_OWNING_ORGS_ASKED,
  MAX_MENTION_TEAMS,
  MAX_TEAM_MENTION_PAGE,
  ROLES,
  type AgentState,
  type AgentStop,
  type BulkAccessBody,
  type GrantChange,
  type GrantPut,
  type GrantScope,
  type GrantsAnswer,
  type ShutOutAnswer,
  type Invitation,
  type InvitationAsk,
  type InvitationCreate,
  type MadeAnswer,
  type InvitationsAnswer,
  type InvitationListed,
  type Member,
  type MemberRole,
  type MembersAnswer,
  type PublicAnswer,
  type PeopleAnswer,
  type PeopleByRoleAnswer,
  type PeopleByRoleQuery,
  type ApproversAnswer,
  type AskableTeam,
  type AssignableAnswer,
  type Person,
  type ShutOut,
  type Role,
  type CappedBy,
  type CountsAs,
  type RoleAnswer,
  type RoleQuery,
  type Source,
  type PeopleQuery,
  type Affiliation,
  type UsersQuery,
  type UsersAnswer,
  type User,
  type Standing,
  type StandingAnswer,
  type InvitationsQuery,
  type RolesAnswer,
  type Team,
  type TeamRole,
  type TeamsAsked,
  type TeamsWhichAnswer,
  type TeamsExpandAnswer,
  type WhichAnswer,
  type MentionedAnswer,
  type MentionedQuery,
} from "./reach.ts";

/** How long an invitation stays open: 7 days, as GitHub's. */
const INVITATION_MS = 7 * 86_400_000;
/** Live invitations a Tenant holds at most; one more is refused 422 until some are answered or lapse. */
const MAX_INVITATIONS = 1_000;
/** Invitations one GET /reach/invitations answers at most. */
const INVITATIONS_LISTED = 100;

const refuse = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

// ---- the rule's answers ----

/** The display login for an account this Tenant holds, for a refusal's words. */
function loginOf(context: Tenant.Context, accountId: number): string {
  return heldLogin(context, accountId) ?? "account " + String(accountId);
}

/** An account's login where this Tenant holds its row: undefined for one it knows only by id. */
function heldLogin(
  context: Tenant.Context,
  accountId: number,
): string | undefined {
  return DirectorySql.selectAccount(context.sql, accountId)?.login;
}

/**
 * RoleAnswer.countsAs for `accounts[0]`, the rest being its chain: an agent with only what its maker
 * had as it was made counts as the agent above it that was given its own (ReachSql.countsAt).
 */
function countsAs(
  context: Tenant.Context,
  repoId: number,
  accounts: readonly number[],
): CountsAs | null {
  const at = ReachSql.countsAt(context.sql, repoId, accounts);
  const id = accounts[at];
  return at < 1 || id === undefined
    ? null
    : { accountId: id, login: loginOf(context, id) };
}

/**
 * RoleAnswer.cappedBy: the person at the root of an agent's chain, where they hold less here than
 * the agent's own rows give it (`own`). No read but their login.
 */
function cappedBy(
  context: Tenant.Context,
  accounts: readonly number[],
  { lowest, own }: ReachSql.Judged,
): CappedBy | null {
  const [principal, ...chain] = accounts;
  const person = chain.find((id) => !isAgentId(id));
  if (principal === undefined || !isAgentId(principal) || person === undefined)
    return null;
  return lowest >= own
    ? null
    : {
        accountId: person,
        login: heldLogin(context, person) ?? null,
        role: ReachSql.roleAt(lowest),
      };
}

/**
 * What a direct grant keeps its holder's writes to: nothing (null) where another source gives write,
 * since grants add.
 */
function narrowing(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  grant: { readonly refs: string | null; readonly paths: string | null },
  deletedOwner?: number,
): {
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
} {
  // A grant without limits keeps to none, so the rank isn't read.
  if (grant.refs === null && grant.paths === null)
    return { refs: null, paths: null };
  const others = ReachSql.rankOn(
    sql,
    repoId,
    accountId,
    { public: true, direct: false },
    deletedOwner,
  );
  return others >= ReachSql.rankOf("write")
    ? { refs: null, paths: null }
    : {
        refs: ReachSql.patterns(grant.refs),
        paths: ReachSql.patterns(grant.paths),
      };
}

/**
 * The lowest rank over a principal and its chain (`accounts`, the principal first) here: an agent's
 * own rows, at most its person's role (ReachSql.lowestRank), and what its own rows alone give. An
 * organization's own agent with no person in its chain (none is made so: a person or the organization
 * starts every chain) has nothing. Nor has anyone while the organization is deleted (githost#362),
 * whoever asks: a repository that still has its id asks here, so no request that holds one gets in.
 */
function judged(
  context: Tenant.Context,
  repoId: number,
  accounts: readonly number[],
  deletedOwner?: number,
): ReachSql.Judged {
  const [principal] = accounts;
  const { entity } = context;
  const unrooted =
    principal !== undefined &&
    entity.kind === "Organization" &&
    accounts.every((id) => isAgentId(id)) &&
    DirectorySql.selectAccount(context.sql, principal)?.ownerId ===
      entity.tenantId;
  return unrooted || entity.deletion !== undefined
    ? { lowest: 0, own: 0 }
    : ReachSql.judgedOn(context.sql, repoId, accounts, deletedOwner);
}

/** `judged`'s lowest rank alone. */
const judgedRank = (
  context: Tenant.Context,
  repoId: number,
  accounts: readonly number[],
): number => judged(context, repoId, accounts).lowest;

/**
 * `GET /reach/role`: no role where a repository is only public, since its own row says whether it
 * still is (repo/can.ts adds that floor; this Tenant hears of a change later). Else the lowest role
 * over the principal and each link of its chain, each link's direct-grant narrowing where its other
 * sources give less than write, the principal's teams, and an agent's grant version (read at its home
 * when that isn't this Tenant: one call). Of a deleted repository, what it would be were it live
 * (RoleQuery.deletedOwner).
 */
async function role(
  context: Tenant.Context,
  q: RoleQuery,
): Promise<RoleAnswer> {
  if (q.chain.length > MAX_CHAIN)
    refuse(
      400,
      "chain-too-long",
      "A chain is at most " + String(MAX_CHAIN) + " links",
    );
  const sql = context.sql;
  const accounts = [q.accountId, ...q.chain];
  // A row reach 0022 couldn't give a path takes the one this request names, once.
  AccessSetOps.fillPathOnUse(context, q.repoId, q.accountId, q.homeId, q.chain);
  const ranks = judged(context, q.repoId, accounts, q.deletedOwner);
  const { lowest } = ranks;
  const refs: GrantScope[] = [];
  const paths: GrantScope[] = [];
  let named = false;
  for (const id of accounts) {
    const grant = ReachSql.selectAccess(sql, q.repoId, id);
    if (grant === undefined) continue;
    if (id === q.accountId) named = true;
    const { refs: r, paths: p } = narrowing(
      sql,
      q.repoId,
      id,
      grant,
      q.deletedOwner,
    );
    if (r !== null)
      refs.push({ accountId: id, login: loginOf(context, id), patterns: r });
    if (p !== null)
      paths.push({ accountId: id, login: loginOf(context, id), patterns: p });
  }
  const { epoch } = context.entity;
  // Before the await below, with the rows just read: a change during it is one to tell.
  // No role is noted too: the repository may hold that while it's public.
  ReachAskersOps.asked(context, q.asker ?? q.repoId, Date.now());
  const home =
    q.homeId === null
      ? null
      : await TenantAuth.homeStanding(context, q.accountId, q.homeId);
  if (home !== null && q.homeId !== context.entity.tenantId)
    MadeOps.visited(context, q.repoId, q.accountId, q.chain, Date.now());
  return {
    role: ReachSql.roleAt(lowest),
    inside: lowest > 0,
    epoch,
    refs,
    paths,
    named,
    // Its home too: an agent acting alone, with no chain, names the person it belongs to only there.
    blocked: BlocksSql.anyBlocked(
      sql,
      q.homeId === null ? accounts : [...accounts, q.homeId],
    ),
    // Asked only where there's no role to go by: someone let in since has one.
    shutOut:
      lowest === 0 &&
      accounts.some(
        (id) => isAgentId(id) && ReachSql.isShutOut(sql, q.repoId, id),
      ),
    org: context.entity.kind === "Organization",
    countsAs: countsAs(context, q.repoId, accounts),
    cappedBy: cappedBy(context, accounts, ranks),
    version: home?.version ?? null,
    ended: home?.ended ?? false,
    stopped: home?.stopped ?? null,
    teams:
      context.entity.kind === "Organization"
        ? ReachSql.teamsOf(sql, q.accountId)
        : [],
  };
}

/**
 * `GET /reach/standings/:accountId`: whether an agent homed here may act. 404 for any other account, and
 * for an agent that was never said to, or is denied: the caller refuses it (fail closed).
 */
function standingOf(
  context: Tenant.Context,
  accountId: number,
): StandingAnswer {
  const a = DirectorySql.selectAccount(context.sql, accountId);
  const row =
    a === undefined || a.kind !== "Bot"
      ? undefined
      : ReachSql.selectStanding(context.sql, accountId);
  if (row === undefined || row.state === "denied")
    return refuse(
      404,
      "not-found",
      "No such agent here, or it isn't known to be able to act yet",
    );
  return {
    accountId,
    version: row.version,
    ended: row.state === "ended",
    stopped: row.stopped,
    stoppedBy: row.stoppedBy,
    resumedAt: row.resumedAt,
    retiredAt: row.retiredAt,
  };
}

/** What an agent's Account says of whether it may act, at one version. */
interface Said {
  readonly version: number;
  readonly state: AgentState;
  readonly stopped: AgentStop | null;
}

/**
 * An agent's standing, as its Account's stream delivered it: kept, with when the agent began again if
 * this ends a stop or a revocation. `early`: heard before its turn (narrowTo). An older version than the
 * one held changes nothing: false.
 */
function putStanding(
  context: Tenant.Context,
  accountId: number,
  next: Said,
  now: number,
  early = false,
): boolean {
  const { sql } = context;
  const { version, state, stopped } = next;
  const old = ReachSql.selectStanding(sql, accountId);
  // An older version than the one held, replayed or late, changes nothing.
  if (old !== undefined && version < old.version) return false;
  // One that replaces another, or whose turn has come: the repositories here forget what they hold.
  if (old !== undefined && (version > old.version || old.early))
    ReachAskersOps.changed(context);
  const isNow = isCutOff(next);
  const began = old !== undefined && isCutOff(old) && !isNow;
  const ended = state === "ended";
  // Revoked or retired: what it made isn't its again if it's restored.
  if (ended) {
    forgetMade(context, accountId, now);
    // Nor does it want the keys it asked for: nobody is asked for one by an agent that's gone.
    WaitingActor.askerGone(sql, accountId);
  }
  ReachSql.putStanding(sql, accountId, {
    version,
    state,
    early,
    stopped,
    stoppedBy: isNow ? (stopped?.by ?? null) : (old?.stoppedBy ?? null),
    resumedAt: began ? now : (old?.resumedAt ?? null),
    // Revoked or retired: the keys it was given until now aren't its again if it's restored.
    endedAt: ended ? now : null,
  });
  return true;
}

/** An agent ended: the role that making them gave it goes from the repositories it made here, and it deletes none. */
function forgetMade(
  context: Tenant.Context,
  accountId: number,
  now: number,
): void {
  AuditActs.following(context, now, "agent-ended", () =>
    ReachSql.endMadeRepos(context.sql, accountId),
  );
}

/**
 * A standing whose turn came after a newer one was heard early (narrowTo). The newer one stands, and this
 * one still does what can't be undone: an end forgets what the agent made and the keys it was given until
 * then, and a stop or an end keeps off what it had set going. As of the event, not now, so what it's given
 * or does since it was restored stays. Only for an event in its turn while one was heard early: an older
 * one arriving late or replayed, with nothing heard ahead of it, changes nothing, as in putStanding.
 *
 * Two edges, both only while the home was behind. A repository the agent made once restored is forgotten
 * too, since nothing kept says when it was made; a person can give it back. A key given between the end and
 * the home hearing of it stays: it was given to an agent already ended, on purpose.
 */
function overtaken(
  context: Tenant.Context,
  accountId: number,
  was: Omit<Said, "version"> & { readonly at: number },
  now: number,
): void {
  if (ReachSql.selectStanding(context.sql, accountId)?.early !== true) return;
  if (!isCutOff(was)) return;
  const ended = was.state === "ended";
  if (ended) forgetMade(context, accountId, now);
  ReachSql.putOvertaken(context.sql, accountId, {
    at: was.at,
    ended,
    stoppedBy: was.stopped?.by ?? null,
  });
  // Held by the repositories too: what's going there is judged by when it began again.
  ReachAskersOps.changed(context);
}

/**
 * A standing heard before its turn (ingest's narrowAhead): what it takes away, at its version, and nothing
 * it gives back. An agent stopped, ended or denied here stays so until its turn comes and says otherwise, at
 * the same version. Nothing for an agent with none here, which is refused already, or for a version held.
 */
function narrowTo(
  context: Tenant.Context,
  accountId: number,
  next: Said,
  now: number,
): void {
  const held = ReachSql.selectStanding(context.sql, accountId);
  if (held === undefined || next.version <= held.version) return;
  putStanding(
    context,
    accountId,
    {
      version: next.version,
      state: held.state === "live" ? next.state : held.state,
      stopped: next.stopped ?? held.stopped,
    },
    now,
    true,
  );
}

/**
 * An agent homed here was retired, as its Account's stream says before the standing that closes it. One
 * that might act until now leaves the runs it set going to finish (StandingAnswer.retiredAt); one
 * stopped or revoked already had them cut off, and stays so.
 */
function retired(
  context: Tenant.Context,
  accountId: number,
  now: number,
): void {
  const { sql } = context;
  const held = ReachSql.selectStanding(sql, accountId);
  if (held === undefined) return;
  if (!isCutOff(held)) ReachSql.setRetired(sql, accountId, now);
}

/** An agent homed here was revoked: one retired before leaves nothing to finish. */
function revoked(context: Tenant.Context, accountId: number): void {
  ReachSql.clearRetired(context.sql, accountId);
}

/**
 * `POST /reach/members/which`: of ≤ MAX_WHICH ids, the members and the owners, and how the caller
 * stands (null for a service). 422 past it.
 */
function which(
  context: Tenant.Context,
  ids: readonly number[],
  caller: "owner" | "member" | null,
): WhichAnswer {
  if (ids.length > MAX_WHICH)
    refuse(422, "too-many-ids", "At most " + String(MAX_WHICH) + " ids");
  const rows = ReachSql.whichMembers(context.sql, ids);
  return {
    members: rows.map((r) => r.accountId),
    owners: rows.filter((r) => r.role === "owner").map((r) => r.accountId),
    caller,
  };
}

/**
 * `POST /reach/roles`: each (repository, account) pair's role by the one rule (a public repository
 * counting as read), for an Inbox's settle turn. Bounded: ≤ MAX_ROLES_REPOS × MAX_ROLES_ACCOUNTS
 * local reads, and no call. A repository not here is left out, as is a pair with no role.
 */
function roles(
  context: Tenant.Context,
  repos: readonly number[],
  accounts: readonly number[],
  only: {
    readonly assignable: boolean;
    readonly people: boolean;
    readonly granted?: boolean | undefined;
    readonly limits?: boolean | undefined;
    readonly judged?: boolean | undefined;
    readonly chains?: ReadonlyMap<number, readonly number[]> | undefined;
  } = {
    assignable: false,
    people: false,
  },
): RolesAnswer {
  const { assignable } = only;
  if (repos.length > MAX_ROLES_REPOS || accounts.length > MAX_ROLES_ACCOUNTS)
    refuse(
      422,
      "too-many-pairs",
      "At most " +
        String(MAX_ROLES_REPOS) +
        " repositories and " +
        String(MAX_ROLES_ACCOUNTS) +
        " accounts",
    );
  countItems(new Set(repos).size * new Set(accounts).size);
  const out: RolesAnswer["roles"][number][] = [];
  const write = ReachSql.rankOf("write");
  // A retired agent is never assigned or asked a review: as heard here, from its own
  // Account's stream.
  const retired =
    only.people || assignable
      ? DirectorySql.selectRetired(context.sql, [...new Set(accounts)])
      : new Set<number>();
  for (const repoId of new Set(repos))
    for (const accountId of new Set(accounts)) {
      if (retired.has(accountId)) continue;
      const rank =
        only.judged === true
          ? judgedRank(context, repoId, [
              accountId,
              ...(only.chains?.get(accountId) ?? []),
            ])
          : MadeOps.rankOn(
              context,
              repoId,
              accountId,
              { public: !assignable && only.granted !== true, direct: true },
              only.chains?.get(accountId),
            );
      // An organization is never asked or assigned anything.
      if (
        (only.people || assignable) &&
        DirectorySql.selectAccount(context.sql, accountId)?.kind ===
          "Organization"
      )
        continue;
      // Assignable as GET /reach/assignable lists them: a writer, or a member with any role here.
      if (
        assignable &&
        !(
          rank >= write ||
          (rank > 0 &&
            ReachSql.selectMember(context.sql, accountId) !== undefined)
        )
      )
        continue;
      const role = ReachSql.roleAt(rank);
      if (role === null) continue;
      const grant =
        only.limits === true
          ? ReachSql.selectAccess(context.sql, repoId, accountId)
          : undefined;
      out.push({
        repoId,
        accountId,
        role,
        ...(only.limits !== true
          ? {}
          : grant === undefined
            ? { refs: null, paths: null }
            : narrowing(context.sql, repoId, accountId, grant)),
      });
    }
  return { roles: out };
}

/** The viewer a front's reach read is bounded by: its id, and for an agent its chain. */
/**
 * `POST /reach/roles` for a front acting on a viewer's seal (api `reach`): only what the viewer may
 * see, as GitHub's collaborator permission says it. Their own role on a repository they read, and
 * anyone's on one they write; every other pair is left out, as a pair with no role is. An agent
 * viewer's own role is the lowest over it and its chain, as GET /reach/role and can() judge it, and
 * nothing on a repository outside its token or grant. No subrequests.
 */
function rolesSeen(
  access: Tenant.ContextAccess,
  answer: RolesAnswer,
  viewer: Principal,
): RolesAnswer {
  const write = ROLES.indexOf("write") + 1;
  const own = new Map<number, number>();
  for (const repoId of new Set(answer.roles.map((r) => r.repoId)))
    own.set(
      repoId,
      TenantAuth.rankWithin(access, viewer, repoId, {
        public: true,
        direct: true,
      }),
    );
  const roles: RolesAnswer["roles"][number][] = [];
  for (const r of answer.roles) {
    const rank = own.get(r.repoId) ?? 0;
    if (r.accountId === viewer.id) {
      // The lower of the viewer's own rank (an agent's over its chain and grant) and the pair's as
      // asked (a granted-only read leaves a public repository's openness out).
      const role = ReachSql.roleAt(Math.min(rank, ReachSql.rankOf(r.role)));
      if (role !== null) roles.push({ ...r, role });
    } else if (rank >= write) roles.push(r);
  }
  return { roles };
}

/**
 * `GET /reach/mentioned`: what a comment box on a repository may know of an agent its viewer names.
 * What the viewer may do and whether the agent works there, never its role, since a reader may not see who else has access (rolesSeen). The viewer
 * reads a public repository like any other; the agent works there only by a role it was given,
 * or anyone could name any agent on any public repository. Whether the agent's computer is offline is on its own row
 * here, for the front to tell those who may know (githost#1089). No subrequests.
 */
function mentioned(
  access: Tenant.ContextAccess,
  viewer: Principal,
  q: MentionedQuery,
): MentionedAnswer {
  const { context } = access;
  const open = { public: true, direct: true };
  const rank = Math.min(
    TenantAuth.rankWithin(access, viewer, q.repoId, open),
    MadeOps.rankOn(context, q.repoId, viewer.id, open, viewer.chain),
  );
  const reads = rank > 0;
  const { sql, entity } = context;
  const offline = Listing.offlineHeardBy(
    reads ? (ListingSql.select(sql, q.agentId)?.offline ?? null) : null,
    viewer.id,
    entity.kind === "Organization" ? entity.tenantId : null,
  );
  return {
    reads,
    offline: offline === null ? null : { computer: offline.computer },
    writes: rank >= ReachSql.rankOf("write"),
    works:
      reads &&
      MadeOps.rankOn(
        context,
        q.repoId,
        q.agentId,
        { public: false, direct: true },
        q.chain,
      ) > 0,
  };
}

/**
 * `GET /reach/role` for auth's wake check (auth `wake`, for an agent): only that agent's own role.
 * 403 for anyone else's.
 */
function requireOwnRole(access: Tenant.ContextAccess, accountId: number): void {
  const claims = access.opened?.claims;
  if (
    claims === undefined ||
    claims.kind !== "service" ||
    claims.acting.kind !== "for" ||
    claims.acting.id !== accountId
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "auth's wake check asks only its agent's own role",
    });
}

/**
 * `POST /reach/access/:repoId`: each grant written as a direct grant, unrestricted, in one
 * transaction with one epoch bump. The repository needn't be listed here yet: its `repo/created`
 * may still be on its way, and a grant waits for it as any row keyed by its id does. Another
 * owner's agent (the acceptance interface's are acceptance-agents', not this Tenant's) has its home
 * learned first, as putAccessByAdmin does, so the grant reaches its lists (/user/repos, search): one
 * directory read, only for agents not known here.
 */
async function bulkAccess(
  access: Tenant.ContextAccess,
  repoId: number,
  grants: BulkAccessBody["grants"],
): Promise<void> {
  const { context } = access;
  if (grants.length > MAX_BULK_GRANTS)
    refuse(
      422,
      "too-many-grants",
      "At most " + String(MAX_BULK_GRANTS) + " grants",
    );
  // Held per grant it carries (the route's `each`).
  countItems(grants.length);
  const unknown = grants
    .map((g) => g.id)
    .filter(
      (id) =>
        isAgentId(id) &&
        DirectorySql.selectAccount(context.sql, id) === undefined &&
        ReachSql.selectAgentHome(context.sql, id) === null,
    );
  const homes = await ownersOf(context, unknown);
  const now = Date.now();
  AuditActs.byCaller(access, now, () => {
    for (const [id, home] of homes)
      ReachSql.putAgentHome(context.sql, id, home);
    grantWhole(context, repoId, grants, now);
    ReachSql.setMadeGiven(context.sql, repoId);
  });
}

/** Each grant written as an unrestricted direct grant, in the caller's transaction. */
function grantWhole(
  context: Tenant.Context,
  repoId: number,
  grants: readonly { readonly id: number; readonly role: Role }[],
  now: number,
  root: number | null = null,
): void {
  if (grants.length === 0) return;
  const at = AccessSetSql.timeAfterMarks(context.sql, now);
  for (const g of grants) {
    ReachSql.putAccess(
      context.sql,
      repoId,
      g.id,
      { role: g.role, refs: null, paths: null },
      at,
      root,
    );
    ViewsOps.standingChanged(context, g.id, now);
    ViewsOps.grantChanged(context, repoId, g.id, g.role, now);
  }
  // Their logins, for the people list's order.
  ReachLoginsOps.joined(context, now);
  ReachAskersOps.changed(context);
}

/**
 * A repository here was just made by an owned agent (`makers`: the agent, then its chain, creator first, up to the
 * person): the maker gets its role there (AccessSetOps.madeRole), in
 * the transaction that lists it (ingest's `repo/made`, right behind `repo/created`), when it's this account's own
 * agent, since ownership gives an agent no role. It alone: a chain answers for an agent, it doesn't own what the
 * agent makes. The agents above it reach the repository only through their own roles and grants; in the
 * lowest-over-chain rule they neither raise nor lower the maker's rank there (ReachSql's linkRank, made below). Part
 * of the act that made the repository (`cause`), with its maker and chain as `makers` says.
 */
function made(
  context: Tenant.Context,
  repoId: number,
  makers: readonly number[],
  cause: Audit.Cause | null,
  now: number,
): void {
  const [maker, ...chain] = makers;
  if (maker === undefined) return;
  const by: Audit.By = {
    kind: "agent",
    id: maker,
    owner: context.entity.tenantId,
    chain,
  };
  const role =
    DirectorySql.selectAccount(context.sql, maker)?.ownerId ===
    context.entity.tenantId
      ? AccessSetOps.madeRole(context, maker)
      : null;
  AuditActs.following(
    context,
    now,
    "repository-made",
    () => {
      if (role === null) return;
      const { ended } = ReachSql.putMadeRepo(
        context.sql,
        madeRepo(context, makers, repoId, now),
        false,
      );
      // Revoked or retired since its place was held, it's given nothing, as it would keep nothing (forgetMade).
      const own = ended ? [] : [{ id: maker, role }];
      // Nobody outside its tree gave it this, so in a required review it counts as before.
      grantWhole(context, repoId, own, now, rootOf(makers));
    },
    cause === null ? AuditActs.causeBy(by) : { ...cause, by },
  );
}

/**
 * `POST /reach/teams/which`: ≤ MAX_WHICH slugs to the teams this org has (Repo's code owners,
 * resolved once per CODEOWNERS blob). An unknown slug is left out.
 */
function teamsWhich(
  context: Tenant.Context,
  asked: TeamsAsked,
): TeamsWhichAnswer {
  const n = "slugs" in asked ? asked.slugs.length : asked.ids.length;
  if (n > MAX_WHICH)
    refuse(
      422,
      "too-many-slugs",
      "At most " + String(MAX_WHICH) + " team slugs or ids",
    );
  return {
    teams:
      "slugs" in asked
        ? ReachSql.teamsBySlugs(context.sql, asked.slugs)
        : ReachSql.teamsByIds(context.sql, asked.ids),
  };
}

/**
 * `POST /reach/teams/expand`: whom ≤ MAX_MENTION_TEAMS teams hold between them, as they stand now,
 * read live from team_members (never a copy, so a member who just joined is there), for a writer
 * who is the org's member (none for anyone else). Ascending from `after`, so each page reads at
 * most one page of each team, however big they are. An unknown slug is left out. By id, for whoever
 * asks: an environment's reviewers.
 */
function expandTeams(
  context: Tenant.Context,
  asked:
    | { readonly slugs: readonly string[]; readonly actorId: number }
    | { readonly ids: readonly number[] },
  after: number,
): TeamsExpandAnswer {
  if (("slugs" in asked ? asked.slugs : asked.ids).length > MAX_MENTION_TEAMS)
    refuse(
      422,
      "too-many-slugs",
      "At most " + String(MAX_MENTION_TEAMS) + " team slugs",
    );
  // Only the org's member reaches its teams by a mention (main's readersOf).
  if (
    "slugs" in asked &&
    ReachSql.selectMember(context.sql, asked.actorId) === undefined
  )
    return { members: [], next: null };
  const teams =
    "slugs" in asked
      ? ReachSql.teamsBySlugs(context.sql, asked.slugs)
      : ReachSql.teamsByIds(context.sql, asked.ids);
  const found = new Set(
    teams.flatMap((t) =>
      ReachSql.listTeamMembers(
        context.sql,
        t.teamId,
        after,
        MAX_TEAM_MENTION_PAGE + 1,
      ).map((m) => m.accountId),
    ),
  );
  const all = [...found].sort((a, b) => a - b);
  const members = all.slice(0, MAX_TEAM_MENTION_PAGE);
  return {
    members,
    next: all.length > members.length ? (members.at(-1) ?? null) : null,
  };
}

// ---- members ----

function requireOrg(context: Tenant.Context): void {
  if (context.entity.kind !== "Organization")
    refuse(404, "not-found", "Only an organization has members");
}

const NOT_A_MEMBER =
  "Only a person or an agent can be an organization's member";

/**
 * An agent made a member, at once: the organization's own, or any of a member's (githost#734). It's no say over
 * the agent and no repository to it, so there's nobody to invite; its person is told, and may take it out
 * (removeMember). Its own roles still decide what it reaches, never the base role or a team's. Never an owner:
 * an organization comes back to a person, and an agent that could remove its people or be its last owner
 * wouldn't.
 */
async function putAgentMember(
  access: Tenant.ContextAccess,
  caller: Principal,
  accountId: number,
  memberRole: MemberRole,
  now: number,
): Promise<{ readonly member: Member; readonly home: number | null }> {
  const { context } = access;
  requireMemberRole(memberRole);
  const home = await agentHomeToLearn(context, accountId);
  // Asked again after the read: an owner removed meanwhile adds no one.
  TenantAuth.requireOwner(access, "write");
  if (agentOwner(context, accountId, home) === null)
    return refuse(404, "not-found", "No such user or agent");
  requireOwnerHere(context, accountId, home);
  return writeAgentMember(access, accountId, home, caller.id, now);
}

/** 422 unless an agent's owner is this organization or a member of it: it's a member only while they are. */
function requireOwnerHere(
  context: Tenant.Context,
  accountId: number,
  home: number | null,
): void {
  const owner = agentOwner(context, accountId, home);
  if (
    owner === null ||
    (owner !== context.entity.tenantId &&
      ReachSql.selectMember(context.sql, owner) === undefined)
  )
    refuse(
      422,
      "not-a-member",
      "An organization takes its own agents and its members' agents. Add the agent's owner first.",
    );
}

/**
 * 422 `blocked` where `accountId` is blocked here, or an agent's owner is (githost#363): a role given to them would do
 * nothing while the block lasts, so whoever gives it hears that first. `home`: an agent's, where it was just learned.
 */
function refuseBlocked(
  context: Tenant.Context,
  accountId: number,
  home: number | null,
): void {
  const owner = isAgentId(accountId)
    ? agentOwner(context, accountId, home)
    : null;
  if (
    BlocksSql.anyBlocked(
      context.sql,
      owner === null ? [accountId] : [accountId, owner],
    )
  )
    refuse(
      422,
      "blocked",
      isAgentId(accountId)
        ? "This agent, or whoever owns it, is blocked here: unblock them first"
        : "They're blocked here: unblock them first",
    );
}

/** 422 for an agent as an owner: only a person owns an organization. */
function requireMemberRole(memberRole: MemberRole): void {
  if (memberRole !== "member")
    refuse(
      422,
      "not-a-user",
      "Only a person can own an organization: add the agent as a member",
    );
}

/** Who owns an agent: this Tenant's row, the home recorded for it, or the one just learned. */
function agentOwner(
  context: Tenant.Context,
  accountId: number,
  home: number | null,
): number | null {
  return (
    DirectorySql.selectAccount(context.sql, accountId)?.ownerId ??
    ReachSql.selectAgentHome(context.sql, accountId) ??
    home
  );
}

/**
 * An agent's member row written, and its home and its person told, in one transaction; a member already is as
 * it was. `by`: who did it, null for a site administrator.
 */
function writeAgentMember(
  access: Tenant.ContextAccess,
  accountId: number,
  learned: number | null,
  by: number | null,
  now: number,
  why?: Audit.Why,
): { readonly member: Member; readonly home: number | null } {
  const { context } = access;
  return AuditActs.byCaller(
    access,
    now,
    () => {
      const member: Member = { accountId, role: "member", state: "active" };
      if (ReachSql.selectMember(context.sql, accountId) !== undefined)
        return { member, home: null };
      refuseBlocked(context, accountId, learned);
      if (learned !== null)
        ReachSql.putAgentHome(context.sql, accountId, learned);
      ReachSql.putMember(context.sql, accountId, "member");
      const person = agentOwner(context, accountId, learned);
      if (person !== null)
        ReachAgentToldOps.queueMember(context, {
          accountId,
          person,
          by,
          at: now,
        });
      ReachAskersOps.changed(context);
      ReachLoginsOps.joined(context, now);
      return {
        member,
        home: ViewsOps.standingChanged(context, accountId, now),
      };
    },
    why,
  );
}

/**
 * `PUT /reach/members/:accountId`: a member's role, or an invitation for an account that isn't
 * one (pending until it accepts); an agent the organization or the caller owns joins at once
 * (putAgentMember). Refuses the last owner's demotion, and an account known here that is neither a
 * person nor an agent. With the member, the home a role change goes to (null: none), which the
 * route delivers to before it answers.
 */
async function putMember(
  access: Tenant.ContextAccess,
  accountId: number,
  memberRole: MemberRole,
  now: number,
): Promise<{ readonly member: Member; readonly home: number | null }> {
  const context = access.context;
  requireOrg(context);
  const p = TenantAuth.requireOwner(access, "write");
  if (isAgentId(accountId))
    return await putAgentMember(access, p, accountId, memberRole, now);
  // An account this Tenant holds is known by kind. Any other is invited, and only a person's seal can
  // accept, so whoever joins this way is a person.
  const known = DirectorySql.selectAccount(context.sql, accountId);
  if (known !== undefined && known.kind !== "User")
    refuse(422, "not-a-user", NOT_A_MEMBER);
  const others =
    memberRole === "owner" ? NOBODY : await othersIfOwner(context, accountId);
  return AuditActs.byCaller(access, now, () => {
    // Again, since the directory was asked in between: the caller may own this no longer.
    TenantAuth.requireOwner(access, "write");
    const current = ReachSql.selectMember(context.sql, accountId);
    if (current === undefined) {
      refuseBlocked(context, accountId, null);
      underDailyLimit(context.sql, 0, now);
      const replaced = ReachSql.removeOrgInvitationOf(context.sql, accountId);
      const made = written(
        ReachSql.putInvitation(
          context.sql,
          {
            kind: "org",
            repoId: null,
            inviteeId: accountId,
            role: memberRole,
            refs: null,
            paths: null,
          },
          p.id,
          now,
          now + INVITATION_MS,
          MAX_INVITATIONS,
        ),
      );
      const invitation = toInvitation(made);
      ViewsOps.invited(context, invitation, now);
      ReachInvitedOps.queue(context, invitation, replaced);
      const member: Member = { accountId, role: memberRole, state: "pending" };
      return { member, home: null };
    }
    if (current.role === "owner" && memberRole !== "owner")
      OwnersOps.requireAnother(context, accountId, others);
    const row = ReachSql.putMember(context.sql, accountId, memberRole);
    OwnersOps.queueAt(context, now);
    queueDemoted(context, accountId, current.role, memberRole, now);
    let home: number | null = null;
    if (current.role !== memberRole) {
      ReachPersonToldOps.queue(context, {
        accountId,
        changed: { kind: "org", from: current.role },
        by: ReachToldOps.actorOf(access)?.accountId ?? null,
        at: now,
      });
      ReachAskersOps.changed(context);
      home = ViewsOps.standingChanged(context, accountId, now);
    }
    const member: Member = {
      accountId: row.accountId,
      role: row.role,
      state: "active",
    };
    return { member, home };
  });
}

/**
 * `PUT /reach/by-admin/members/:accountId` (S(api, admin), for a site administrator): the member written
 * with no invitation. An open invitation to the org for them goes. An agent is a member once its owner is, and
 * the last owner isn't demoted. The home a change goes to (null: none), which the route delivers to
 * before it answers.
 */
async function putMemberByAdmin(
  access: Tenant.ContextAccess,
  accountId: number,
  memberRole: MemberRole,
  now: number,
): Promise<{ readonly member: Member; readonly home: number | null }> {
  const { context } = access;
  requireOrg(context);
  if (isAgentId(accountId)) {
    requireMemberRole(memberRole);
    const learned = await agentHomeToLearn(context, accountId);
    requireOwnerHere(context, accountId, learned);
    return writeAgentMember(access, accountId, learned, null, now);
  }
  const known = DirectorySql.selectAccount(context.sql, accountId);
  if (known !== undefined && known.kind !== "User")
    refuse(422, "not-a-user", NOT_A_MEMBER);
  const others =
    memberRole === "owner" ? NOBODY : await othersIfOwner(context, accountId);
  return AuditActs.byCaller(access, now, () => {
    if (
      memberRole !== "owner" &&
      ReachSql.selectMember(context.sql, accountId)?.role === "owner"
    )
      OwnersOps.requireAnother(context, accountId, others);
    const from = ReachSql.selectMember(context.sql, accountId)?.role ?? null;
    // Made an owner, they hear it as every owner does of an administrator's act, with the reason (stepped-in-ops.ts).
    // Queued as their own doing, it says nothing, and ends a line that said they were removed.
    if (from !== memberRole)
      ReachPersonToldOps.queue(context, {
        accountId,
        changed: { kind: "org", from },
        by:
          memberRole === "owner"
            ? accountId
            : (ReachToldOps.actorOf(access)?.accountId ?? null),
        at: now,
      });
    return joinAs(context, accountId, memberRole, now);
  });
}

/**
 * In the caller's act: an owner made a member, which auth hears: the tokens they made for the
 * organization's agents end, but on agents they head. Nothing for any other change of role.
 */
function queueDemoted(
  context: Tenant.Context,
  accountId: number,
  before: MemberRole | undefined,
  after: MemberRole,
  now: number,
): void {
  if (before !== "owner" || after === "owner") return;
  QueueSql.enqueue(
    context.sql,
    { type: "reach/owner-demoted", memberId: accountId, at: now },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * In the caller's act: a person made a member with this role at once, with no invitation; an open one
 * to the org for them goes. Their home hears it (the number returned; null: nothing to tell). A block on
 * them goes too: only a site administrator can get here for someone blocked, and where they're naming the
 * owner of an organization nobody can run, nobody could have unblocked them first.
 */
function joinAs(
  context: Tenant.Context,
  accountId: number,
  memberRole: MemberRole,
  now: number,
): { readonly member: Member; readonly home: number | null } {
  const current = ReachSql.selectMember(context.sql, accountId);
  const invite = ReachSql.removeOrgInvitationOf(context.sql, accountId);
  if (invite !== undefined) ViewsOps.uninvited(context, accountId, invite, now);
  if (BlocksSql.remove(context.sql, accountId)) BlocksTell.queueUntold(context);
  const row = ReachSql.putMember(context.sql, accountId, memberRole);
  OwnersOps.queueAt(context, now);
  queueDemoted(context, accountId, current?.role, memberRole, now);
  let home: number | null = null;
  if (current?.role !== memberRole) {
    ReachAskersOps.changed(context);
    home = ViewsOps.standingChanged(context, accountId, now);
    if (current === undefined) ReachLoginsOps.joined(context, now);
  }
  const member: Member = {
    accountId: row.accountId,
    role: row.role,
    state: "active",
  };
  return { member, home };
}

/**
 * `PUT /reach/owners/:accountId` (S(api or web, admin)): a site administrator names an owner of an
 * organization nobody can run: one whose owners' accounts are all revoked, or with none. They own it at
 * once, since nobody here could send the invitation or fix it going unanswered. 409 `has-owner` where
 * any owner can act: the organization is theirs, and an administrator stays out. Judged by the owners
 * here and the directory's marks on their accounts (1), never its copy of who owns what; and the write
 * refuses with 409 `owners-changed` if they aren't the owners it asked about any more.
 */
async function nameOwner(
  access: Tenant.ContextAccess,
  accountId: number,
  now: number,
): Promise<{ readonly member: Member; readonly home: number | null }> {
  const { context } = access;
  requireOrg(context);
  const asked = new Set(OwnersSql.selectOwnerIds(context.sql));
  const acting = await ownersWhoAct(context.directory, [...asked, accountId]);
  if ([...asked].some((id) => acting.has(id)))
    refuse(409, "has-owner", "An owner of this organization can act");
  if (!acting.has(accountId))
    refuse(422, "not-a-user", "An owner is a person whose account is live");
  return AuditActs.byCaller(
    access,
    now,
    () => {
      const owners = OwnersSql.selectOwnerIds(context.sql);
      if (owners.length !== asked.size || owners.some((id) => !asked.has(id)))
        refuse(
          409,
          "owners-changed",
          "This organization's owners changed just now: look again",
        );
      return joinAs(context, accountId, "owner", now);
    },
    "no-owner",
  );
}

/** What requireAnother holds a change to that takes an owner's role: none asked when it takes none. */
async function othersIfOwner(
  context: Tenant.Context,
  accountId: number,
): Promise<ReadonlySet<number>> {
  return ReachSql.selectMember(context.sql, accountId)?.role === "owner"
    ? await OwnersOps.othersWhoAct(context, accountId)
    : NOBODY;
}

const NOBODY: ReadonlySet<number> = new Set();

/**
 * `DELETE /reach/members/:accountId`: an owner removes a member, or a member leaves; for somebody only
 * invited so far, the invitation to join is canceled. The home the
 * change goes to (null: none), which the route delivers to before it answers. `keep`: a person keeps the
 * repositories they were given by name (PUT /orgs/{org}/outside_collaborators); only an owner says so.
 */
async function removeMember(
  access: Tenant.ContextAccess,
  accountId: number,
  now: number,
  keep: boolean,
): Promise<number | null> {
  const context = access.context;
  requireOrg(context);
  const p = TenantAuth.principalOf(access);
  // Leaving is the member's own act, on their own full credential (main refused a token here too).
  if (keep && isAgentId(accountId))
    return refuse(
      422,
      "not-a-user",
      "Only a person is made an outside collaborator: give the agent its repositories again instead",
    );
  // An agent's person takes it out too, since an owner may have made it a member without asking them.
  const own =
    !keep &&
    (p.id === accountId ||
      (isAgentId(accountId) && agentOwner(context, accountId, null) === p.id));
  if (own) TenantAuth.requireFullCredential(p);
  else TenantAuth.requireOwner(access, "write");
  const others = await othersIfOwner(context, accountId);
  const path = await AccessSetOps.pathOf(context, accountId);
  return AuditActs.byCaller(access, now, (): number | null => {
    // Again, since the directory was asked in between: the caller may own this no longer.
    if (!own) TenantAuth.requireOwner(access, "write");
    const current = ReachSql.selectMember(context.sql, accountId);
    if (current === undefined) {
      if (keep)
        return refuse(
          403,
          "not-a-member",
          "Only a member of the organization is made an outside collaborator",
        );
      // Only invited so far: their invitation is canceled, as on GitHub, so nothing still lets them in.
      const invite = ReachSql.removeOrgInvitationOf(context.sql, accountId);
      return invite === undefined
        ? null
        : ViewsOps.uninvited(context, accountId, invite, now);
    }
    if (current.role === "owner")
      OwnersOps.requireAnother(context, accountId, others);
    // A person's team places stay for the mark of their leaving (AccessSetOps.left, below) to refuse
    // and its cascade to delete; an agent's, which no such mark reaches, go now.
    ReachSql.removeMember(
      context.sql,
      accountId,
      isAgentId(accountId) ? "now" : "marked",
    );
    OwnersOps.queueAt(context, now);
    // Their agents joined as theirs, so they leave with them. Their home is this person's, which the
    // route delivers to before it answers. This grows with the person's own agents that are members,
    // and their places on teams (tests/system/rows.json says why it isn't paged yet).
    for (const agentId of ReachSql.memberAgentsOf(context.sql, accountId)) {
      ReachSql.removeMember(context.sql, agentId, "now");
      ViewsOps.standingChanged(context, agentId, now);
    }
    ReachPersonToldOps.queue(context, {
      accountId,
      changed: { kind: "org", from: current.role, kept: keep },
      by: ReachToldOps.actorOf(access)?.accountId ?? null,
      at: now,
    });
    // Added back later, they aren't chosen again. One kept as a collaborator stays as chosen as they were.
    if (!keep) OrgCodespacesSql.unchoose(context.sql, [accountId]);
    // What they were given here goes with them, refused from this act on.
    AccessSetOps.left(context, accountId, path, now, keep);
    // And what a Project of the organization's gave them by name, which the Project asks here (rolesEndedAt).
    if (!keep) ReachSql.noteLeft(context.sql, accountId, now);
    // auth hears it: the tokens this person made for the organization's agents end (A2b).
    QueueSql.enqueue(
      context.sql,
      { type: "reach/member-left", memberId: accountId, at: now },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
    ReachAskersOps.changed(context);
    return ViewsOps.standingChanged(context, accountId, now);
  });
}

/** A page of an org's members, as the route parsed it: by id after `after`, or by login from `cursor`. */
interface MembersPage {
  /** Only owners or only members; null for both. */
  readonly role: MemberRole | null;
  /** 1–100. */
  readonly limit: number;
  /** Only those whose membership is public (GitHub's public members). */
  readonly publicOnly: boolean;
  readonly from:
    | { readonly by: "id"; readonly after: number; readonly skip: number }
    | {
        readonly by: "login";
        readonly cursor: {
          readonly login: string;
          readonly accountId: number;
        } | null;
      };
}

/**
 * `GET /reach/members` and `GET /reach/public-members`: a page of the org's members, each saying
 * whether its membership is public, and the total of the role asked (trigger-kept counts, of the
 * public ones for a public read). Who may ask is the route's to decide. One read of a page and one of a
 * count; no calls.
 */
function members(context: Tenant.Context, q: MembersPage): MembersAnswer {
  const { sql } = context;
  const read = { limit: q.limit + 1, role: q.role, publicOnly: q.publicOnly };
  // One past the page, so the last page names no next.
  const found =
    q.from.by === "login"
      ? ReachSql.listMembersByLogin(sql, q.from.cursor, read)
      : ReachSql.listMembers(sql, q.from.after, { ...read, skip: q.from.skip });
  const rows = found.slice(0, q.limit);
  const last = rows.at(-1);
  const more = found.length > q.limit && last !== undefined;
  const counts = q.publicOnly
    ? ReachSql.selectPublicCounts(sql)
    : ReachSql.selectCounts(sql);
  return {
    members: rows.map((r) => ({
      accountId: r.accountId,
      role: r.role,
      state: "active",
      public: r.public === 1,
    })),
    next: more && q.from.by === "id" ? last.accountId : null,
    cursor:
      more && "loginLc" in last
        ? String(last.accountId) + ":" + last.loginLc
        : null,
    total:
      q.role === "owner"
        ? counts.owner
        : q.role === "member"
          ? counts.member
          : counts.owner + counts.member,
  };
}

/**
 * `PUT` and `DELETE /reach/public-members/:accountId`: a member makes their own membership public or
 * private (GitHub's publicize and conceal). Only that member, on their own seal: anyone else is refused
 * 403, an owner too, as GitHub refuses them. An agent's is never public, since an organization's members
 * who show are people (422 not-a-user); one who isn't a member is refused 403 not-a-member. No calls.
 */
function setPublic(
  access: Tenant.ContextAccess,
  accountId: number,
  shown: boolean,
): void {
  const context = access.context;
  requireOrg(context);
  const p = TenantAuth.principalOf(access);
  if (isAgentId(accountId))
    return refuse(
      422,
      "not-a-user",
      "An agent's membership is never public: an organization's members who show are people",
    );
  if (p.id !== accountId)
    return refuse(
      403,
      "forbidden",
      "Only that member makes their membership public or private",
    );
  if (!ReachSql.setMemberPublic(context.sql, accountId, shown))
    refuse(403, "not-a-member", "Only a member's membership is made public");
}

/**
 * `GET /reach/public-members/:accountId`: whether that account's membership is public, to anyone, a
 * stranger too: its row by its key. An agent's never is. No calls.
 */
function publicMember(
  context: Tenant.Context,
  accountId: number,
): PublicAnswer {
  return {
    public:
      !isAgentId(accountId) && ReachSql.isPublicMember(context.sql, accountId),
  };
}

/** Members the question before the base role goes looks at, and those it names. */
const MAX_BASE_ONLY = 1000;
const MAX_BASE_ONLY_NAMED = 10;
/** The most members and repositories it says exactly who loses what for, and the repositories it names for each. */
const MAX_BASE_LOSS_MEMBERS = 100;
const MAX_BASE_LOSS_REPOS = 100;
/** Rows of what they and their teams were given, read to work it out: 20 roles each, and as many again. The agents' as many. */
const MAX_BASE_LOSS_ROLES = 3_000;
const MAX_BASE_LOSS_NAMED = 10;
const MAX_BASE_KEPT_NAMED = 3;
/** The most agents it looks up the people of. */
const MAX_BASE_LOSS_AGENTS = 500;

/**
 * Who of `keep` loses which repositories, the most first; null past what it works out. `lostBy` has everyone who loses
 * one, with which. `all` is those who lose every one that isn't public, since what they were given is on public repositories,
 * which anyone can read. `alone` has nothing but the base role.
 */
function baseLosses(
  context: Tenant.Context,
  alone: readonly number[],
  keep: readonly number[],
): {
  readonly all: readonly number[];
  readonly lostBy: ReadonlyMap<number, ReadonlySet<number>>;
  readonly losses: Omit<BaseLosses, "agents">;
} | null {
  if (keep.length > MAX_BASE_LOSS_MEMBERS) return null;
  const found = ReachSql.selectBaseLosses(
    context.sql,
    context.entity.tenantId,
    keep,
    MAX_BASE_LOSS_REPOS,
    MAX_BASE_LOSS_ROLES,
  );
  if (found === undefined) return null;
  const { closed, kept } = found;
  const has = (accountId: number, repoId: number): boolean =>
    kept.get(accountId)?.has(repoId) === true;
  const losers = keep
    .map((accountId) => ({
      accountId,
      lost: closed.filter((r) => !has(accountId, r.repoId)),
      keeps: closed.filter((r) => has(accountId, r.repoId)),
    }))
    .filter((p) => p.lost.length > 0);
  const people = losers
    .filter((p) => p.keeps.length > 0)
    .toSorted((x, y) =>
      y.lost.length !== x.lost.length
        ? y.lost.length - x.lost.length
        : x.accountId - y.accountId,
    );
  const every = new Set(closed.map((r) => r.repoId));
  return {
    all: losers.filter((p) => p.keeps.length === 0).map((p) => p.accountId),
    lostBy: new Map([
      ...(closed.length === 0 ? [] : alone.map((id) => [id, every] as const)),
      ...losers.map(
        (p) => [p.accountId, new Set(p.lost.map((r) => r.repoId))] as const,
      ),
    ]),
    losses: {
      repositories: closed.length,
      count: people.length,
      people: people
        .slice(0, MAX_BASE_ONLY_NAMED)
        .map(({ accountId, lost, keeps }) => ({
          accountId,
          count: lost.length,
          names: lost.slice(0, MAX_BASE_LOSS_NAMED).map((r) => r.name),
          keeps: {
            count: keeps.length,
            names: keeps.slice(0, MAX_BASE_KEPT_NAMED).map((r) => r.name),
          },
        })),
    },
  };
}

/**
 * The agents who lose a repository because their person does: `lostBy` says which each person loses. An agent never does
 * more than the person at the root of its chain (lowestRank), so it's those with a role there of their own. Null where
 * it can't be said of every one: too many to read or look up, or one whose person nobody here can name. At most one call.
 */
async function agentsLosing(
  context: Tenant.Context,
  lostBy: ReadonlyMap<number, ReadonlySet<number>>,
): Promise<BaseLosses["agents"]> {
  const repoIds = [...new Set([...lostBy.values()].flatMap((r) => [...r]))];
  if (repoIds.length === 0) return { count: 0, accountIds: [] };
  const on = ReachSql.selectAgentsOn(context.sql, repoIds, MAX_BASE_LOSS_ROLES);
  if (on === undefined || on.size > MAX_BASE_LOSS_AGENTS) return null;
  const persons = new Map<number, number>();
  const unkept: number[] = [];
  for (const agentId of on.keys()) {
    const lineage = AccessSetSql.selectLineage(context.sql, agentId);
    // A chain kept here with no person in it is an organization's own agent that nobody's role holds.
    const person = lineage?.chain.find((id) => !isAgentId(id));
    if (person !== undefined) persons.set(agentId, person);
    else if (lineage === undefined) unkept.push(agentId);
  }
  const known = actedAsHeld(context, unkept);
  if (known.asked.length > MAX_LOOKUP) return null;
  const others = await actedForHere(context, unkept, known);
  for (const agentId of unkept) {
    const other = others.get(agentId);
    if (other?.person === undefined || other.guessed === true) return null;
    persons.set(agentId, other.person);
  }
  const losing = [...on]
    .filter(([agentId, repos]) => {
      const person = persons.get(agentId);
      const lost = person === undefined ? undefined : lostBy.get(person);
      return lost !== undefined && [...repos].some((id) => lost.has(id));
    })
    .map(([agentId]) => agentId)
    .toSorted((a, b) => a - b);
  return {
    count: losing.length,
    accountIds: losing.slice(0, MAX_BASE_ONLY_NAMED),
  };
}

/** `GET /reach/base/only`: who has nothing here but the base role, for the owners asked before it goes (githost#1063). */
async function baseOnly(access: Tenant.ContextAccess): Promise<BaseOnlyAnswer> {
  const { context } = access;
  requireOrg(context);
  TenantAuth.requireOwner(access, "read");
  const { accountIds, keep, more } = ReachSql.selectBaseOnly(
    context.sql,
    MAX_BASE_ONLY,
  );
  const found = more ? null : baseLosses(context, accountIds, keep);
  const all = [...accountIds, ...(found?.all ?? [])].toSorted((a, b) => a - b);
  return {
    count: all.length,
    more,
    accountIds: all.slice(0, MAX_BASE_ONLY_NAMED),
    keep: accountIds.length + keep.length - all.length,
    losses:
      found === null
        ? null
        : {
            ...found.losses,
            agents: await agentsLosing(context, found.lostBy),
          },
  };
}

function putBase(access: Tenant.ContextAccess, base: Role | null): void {
  const context = access.context;
  requireOrg(context);
  TenantAuth.requireOwner(access, "write");
  AuditActs.byCaller(access, Date.now(), () => {
    ReachSql.putBase(context.sql, base);
    ReachAskersOps.changed(context);
  });
}

/**
 * `PUT /reach/by-admin/base` (S(api, admin)): the base role of an organization a site administrator made
 * with no owner yet, with no owner asked.
 */
function putBaseByAdmin(access: Tenant.ContextAccess, base: Role | null): void {
  const { context } = access;
  requireOrg(context);
  AuditActs.byCaller(
    access,
    Date.now(),
    () => {
      ReachSql.putBase(context.sql, base);
      ReachAskersOps.changed(context);
    },
    "organization-made",
  );
}

// ---- teams ----

function slugTaken(
  context: Tenant.Context,
  slug: string,
  teamId: number | null,
): void {
  const other = ReachSql.selectTeamBySlug(context.sql, slug);
  if (other !== undefined && other.teamId !== teamId)
    refuse(409, "slug-taken", "Another team has that slug");
}

/**
 * A team's slug isn't one of the org's agents' names: `@org/x` names either in CODEOWNERS and in
 * mentions, so a team sharing an agent's name would be satisfied by the agent alone (main's
 * createTeam). One directory read.
 */
async function agentHasSlug(
  context: Tenant.Context,
  slug: string,
): Promise<void> {
  if (await agentNamed(context.directory, context.entity.tenantId, slug))
    refuse(409, "slug-taken", "One of the organization's agents has that name");
}

async function createTeam(
  access: Tenant.ContextAccess,
  slug: string,
  name: string,
): Promise<ReachSql.TeamRow> {
  const context = access.context;
  requireOrg(context);
  TenantAuth.requireOwnerOrAdmin(access);
  await agentHasSlug(context, slug);
  return AuditActs.byCaller(access, Date.now(), () => {
    slugTaken(context, slug, null);
    return ReachSql.insertTeam(
      context.sql,
      context.entity.tenantId,
      slug,
      name,
    );
  });
}

/**
 * `PUT /reach/teams/:teamId`: a team's slug and name; 404 for a team that isn't (ids are handed out,
 * never chosen). An owner's, or the team's maintainer's (requireTeamManager). A maintainer can't take
 * a slug another team has had: a CODEOWNERS line or anything else written by slug may still name it,
 * and the name would hand their team what was meant for another.
 */
async function putTeam(
  access: Tenant.ContextAccess,
  teamId: number,
  slug: string,
  name: string,
): Promise<ReachSql.TeamRow> {
  const context = access.context;
  requireOrg(context);
  const as = TenantAuth.requireTeamManager(access, teamId);
  await agentHasSlug(context, slug);
  return AuditActs.byCaller(access, Date.now(), () => {
    slugTaken(context, slug, teamId);
    if (
      as === "maintainer" &&
      ReachSql.slugWasAnotherTeams(context.sql, slug, teamId)
    )
      refuse(
        409,
        "slug-taken",
        "Another team has had that slug; an organization's owner may give it to this one",
      );
    return (
      ReachSql.putTeam(context.sql, teamId, slug, name) ??
      refuse(404, "not-found", "No such team")
    );
  });
}

/** The queued step that deletes what removed teams left: one page of rows a message. */
interface TeamGoneMessage {
  readonly type: "reach/team-gone";
}

/** A removed team's memberships and grants one step deletes. */
const TEAM_GONE_PAGE = 50;

/**
 * `DELETE /reach/teams/:teamId`: an owner's alone; a team's maintainer doesn't delete it, as on GitHub.
 * The team's row goes, and nobody holds anything through it from this act on (ReachSql.placeStands);
 * its memberships and grants go from the queue, a page at a time (reach/team-gone), so the request costs
 * the same however big the team is.
 */
function removeTeam(access: Tenant.ContextAccess, teamId: number): void {
  const context = access.context;
  requireOrg(context);
  TenantAuth.requireOwner(access, "write");
  const now = Date.now();
  AuditActs.byCaller(access, now, () => {
    const { sql } = context;
    if (
      ReachSql.removeTeam(sql, teamId, AuditSql.currentCause(sql)) === undefined
    )
      return;
    QueueSql.ensure(
      sql,
      { type: "reach/team-gone" } satisfies TeamGoneMessage,
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now,
      },
    );
    ReachAskersOps.changed(context);
  });
}

/**
 * `reach/team-gone`: one page of what the removed team with the smallest id left, memberships then
 * grants, audited as following from the act that removed it; the team's note goes once a page comes up
 * short. Queued again while any removed team has rows left. Nothing is told: nobody held anything
 * through these rows since the team went.
 */
function teamGone(context: Tenant.Context, now: number): void {
  const { sql } = context;
  const gone = ReachSql.oldestTeamGone(sql);
  if (gone === undefined) return;
  AuditActs.following(
    context,
    now,
    "team-deleted",
    () => {
      const n = ReachSql.removeGoneTeamRows(sql, gone.teamId, TEAM_GONE_PAGE);
      if (n < TEAM_GONE_PAGE) ReachSql.deleteTeamGone(sql, gone.teamId);
    },
    gone.cause,
  );
  TeamRanksOps.queueIfDue(context, now);
  if (ReachSql.teamsGoing(sql))
    QueueSql.enqueue(
      sql,
      { type: "reach/team-gone" } satisfies TeamGoneMessage,
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

// ---- writers bringing their own agents (githost#648) ----

/** The queued step that removes what an organization's no ended: one page of brought rows a message. */
interface BroughtEndedMessage {
  readonly type: "reach/brought-ended";
}

/** Brought rows one step removes, each with its told messages and the mark that cascades to the agents below. */
const BROUGHT_ENDED_PAGE = 20;

/** Most brought rows the setting's page counts before it says "more than". */
const MAX_BROUGHT_COUNTED = 1000;

/** `GET /reach/writers-bring`: the organization's choice, and how many agents people brought and whose (its owners). */
function writersBring(access: Tenant.ContextAccess): WritersBringAnswer {
  const { context } = access;
  requireOrg(context);
  TenantAuth.requireOwner(access, "read");
  return {
    allowed: ReachSql.selectWritersBring(context.sql).allowed,
    brought: ReachSql.countBrought(context.sql, MAX_BROUGHT_COUNTED),
  };
}

/**
 * `PUT /reach/writers-bring`: an owner's yes or no. A no takes the Tenant's clock's next time (stampClock), so every
 * brought row on a repository that isn't public, given until now, stands no more at once (ReachSql.stands), and
 * every repository asking hears it; the queue then removes them, a page at a time. A yes lets people bring
 * theirs again, and what's brought after it stands, even while the no's pages are still going.
 */
function putWritersBring(
  access: Tenant.ContextAccess,
  allowed: boolean,
): WritersBringAnswer {
  const { context } = access;
  const { sql } = context;
  requireOrg(context);
  TenantAuth.requireOwner(access, "write");
  const now = Date.now();
  AuditActs.byCaller(access, now, () => {
    if (allowed) {
      ReachSql.putWritersBring(sql, true, null, null);
    } else {
      ReachSql.putWritersBring(
        sql,
        false,
        AccessSetSql.stampClock(sql, now),
        AuditSql.currentCause(sql),
      );
      QueueSql.enqueue(
        sql,
        { type: "reach/brought-ended" } satisfies BroughtEndedMessage,
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
    }
    ReachAskersOps.changed(context);
  });
  return writersBring(access);
}

/**
 * A repository here made private or internal while the organization's no stands: what writers brought to it
 * while it was public stands no more from now (ReachSql.stands), and the queue removes it as the no's own.
 */
function broughtVisibility(
  context: Tenant.Context,
  visibility: Directory.Visibility,
  now: number,
): void {
  if (visibility === "public") return;
  if (ReachSql.selectWritersBring(context.sql).allowed) return;
  QueueSql.enqueue(
    context.sql,
    { type: "reach/brought-ended" } satisfies BroughtEndedMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * `reach/brought-ended`: up to BROUGHT_ENDED_PAGE brought rows a no ended, each removed as an administrator's
 * removal would be, without keeping the agent out: its row, the told messages, and one mark at its path that
 * the queue cascades to the agents below in pages of its own. Audited as following from the no. Queued again
 * while a full page came back. Each row already stands no more, so nothing waits on this.
 */
function broughtEnded(context: Tenant.Context, now: number): void {
  const { sql } = context;
  const setting = ReachSql.selectWritersBring(sql);
  if (setting.noAt === null) return;
  const page = ReachSql.selectBroughtEnded(sql, BROUGHT_ENDED_PAGE);
  AuditActs.following(
    context,
    now,
    "writers-said-no",
    () => {
      for (const row of page) {
        const path =
          AccessSetSql.selectAccessPath(sql, row.repoId, row.accountId)
            ?.creatorPath ?? null;
        ReachSql.removeAccess(sql, row.repoId, row.accountId);
        ReachToldOps.queueBy(
          context,
          row.repoId,
          { accountId: row.accountId, from: row.role, to: null },
          null,
          now,
        );
        AccessSetOps.cascadeFrom(context, row.repoId, path, null, now);
        ViewsOps.grantChanged(context, row.repoId, row.accountId, null, now);
        ViewsOps.standingChanged(context, row.accountId, now);
      }
      if (page.length < BROUGHT_ENDED_PAGE)
        ReachSql.clearWritersBringCause(sql);
    },
    setting.cause,
  );
  if (page.length > 0) ReachAskersOps.changed(context);
  if (page.length === BROUGHT_ENDED_PAGE)
    QueueSql.enqueue(
      sql,
      { type: "reach/brought-ended" } satisfies BroughtEndedMessage,
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

// ---- a block's end of roles on deleted repositories (githost#363) ----

/** The queued step that removes the rest of what a block ends: one page of the account's rows a message. */
interface BlockedRolesMessage {
  readonly type: "reach/blocked-roles";
  readonly accountId: number;
  /** The block's act. */
  readonly cause: Audit.Cause | null;
}

/** Roles on deleted repositories one act or step removes. */
const BLOCKED_ROLES_PAGE = 20;

/**
 * In the block's act: the account's roles on deleted repositories go, each as an administrator's removal would
 * take it, so restoring one brings none back. A page here, and the rest from the queue.
 */
function endDeletedRoles(
  context: Tenant.Context,
  accountId: number,
  by: Repo.Actor | null,
  cause: Audit.Cause | null,
  now: number,
): void {
  const { sql } = context;
  const page = ReachSql.selectDeletedAccess(sql, accountId, BLOCKED_ROLES_PAGE);
  for (const { repoId, role } of page) {
    const path =
      AccessSetSql.selectAccessPath(sql, repoId, accountId)?.creatorPath ??
      null;
    ReachSql.removeAccess(sql, repoId, accountId);
    ReachToldOps.queueBy(
      context,
      repoId,
      { accountId, from: role, to: null },
      by,
      now,
    );
    if (isAgentId(accountId))
      AccessSetOps.cascadeFrom(context, repoId, path, null, now);
    ViewsOps.grantChanged(context, repoId, accountId, null, now);
  }
  if (page.length > 0) ViewsOps.standingChanged(context, accountId, now);
  if (page.length === BLOCKED_ROLES_PAGE)
    QueueSql.enqueue(
      sql,
      {
        type: "reach/blocked-roles",
        accountId,
        cause,
      } satisfies BlockedRolesMessage,
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

/** `reach/blocked-roles`: the next page, audited as following from the block; none once they're unblocked. */
function blockedRoles(
  context: Tenant.Context,
  message: BlockedRolesMessage,
  now: number,
): void {
  if (BlocksSql.selectOne(context.sql, message.accountId) === undefined) return;
  AuditActs.following(
    context,
    now,
    "blocked",
    () => {
      endDeletedRoles(context, message.accountId, null, message.cause, now);
    },
    message.cause,
  );
}

/**
 * `PUT /reach/teams/:teamId/members/:accountId`: an account onto a team as `role` (none: a member, or
 * the role it has), or a member's role changed. An owner's, a site administrator's through api, or
 * the team's maintainer's (requireTeamManager): what a maintainer hands out is a place on a team
 * they're on, so nobody gets through them a grant they don't hold. 422 for someone not the org's
 * member. The role it has now.
 */
function putTeamMember(
  access: Tenant.ContextAccess,
  teamId: number,
  accountId: number,
  role: TeamRole | null,
): TeamRole {
  const context = access.context;
  requireOrg(context);
  if (!TenantAuth.isSiteAdmin(access))
    TenantAuth.requireTeamManager(access, teamId);
  // An agent acts as a maintainer through the people it answers to (TenantAuth.maintainsTeam), never a row of its own.
  if (role === "maintainer" && isAgentId(accountId))
    refuse(
      422,
      "validation",
      "An agent can't be a team's maintainer: it manages a team as far as the people it answers to do",
    );
  const at = Date.now();
  return AuditActs.byCaller(access, at, () => {
    if (ReachSql.selectTeam(context.sql, teamId) === undefined)
      refuse(404, "not-found", "No such team");
    const from =
      ReachSql.selectTeamMemberRole(context.sql, teamId, accountId) ?? null;
    const now =
      ReachSql.putTeamMember(
        context.sql,
        teamId,
        accountId,
        role,
        // Past every withdrawal mark so far: a place given just after someone's leaving stands.
        AccessSetSql.timeAfterMarks(context.sql, at),
      ) ??
      refuse(
        422,
        "not-a-member",
        "A team member must be the organization's member",
      );
    if (from !== now)
      ReachPersonToldOps.queue(context, {
        accountId,
        changed: { kind: "team", teamId, from },
        by: ReachToldOps.actorOf(access)?.accountId ?? null,
        at,
      });
    ReachAskersOps.changed(context);
    return now;
  });
}

/**
 * `DELETE /reach/teams/:teamId/members/:accountId`: an org owner's or the team's maintainer's, as
 * GitHub has it. A member doesn't leave a team on their own: a team carries grants and review
 * requests, which its managers arrange.
 */
function removeTeamMember(
  access: Tenant.ContextAccess,
  teamId: number,
  accountId: number,
): void {
  const context = access.context;
  requireOrg(context);
  TenantAuth.requireTeamManager(access, teamId);
  const now = Date.now();
  AuditActs.byCaller(access, now, () => {
    const from =
      ReachSql.selectTeamMemberRole(context.sql, teamId, accountId) ?? null;
    if (!ReachSql.removeTeamMember(context.sql, teamId, accountId)) return;
    if (from !== null)
      ReachPersonToldOps.queue(context, {
        accountId,
        changed: { kind: "team", teamId, from },
        by: ReachToldOps.actorOf(access)?.accountId ?? null,
        at: now,
      });
    ReachAskersOps.changed(context);
  });
}

function requireRepo(context: Tenant.Context, repoId: number): void {
  if (DirectorySql.selectRepo(context.sql, repoId) === undefined)
    refuse(404, "not-found", "Not Found");
}

/**
 * A repository's admin or a site administrator, of one that's here. The latter reads a `deleted`
 * one's too, where the directory says it is: that one has left the listing, while who had access stays
 * until it's purged (unlistRepo), for whoever undeletes it. A repository missing otherwise is refused, so
 * a backup never saves a lost row as one nobody has access to.
 */
function requireReader(
  access: Tenant.ContextAccess,
  repoId: number,
  deleted: boolean,
): void {
  if (deleted && TenantAuth.isSiteAdmin(access)) return;
  requireRepo(access.context, repoId);
  TenantAuth.requireRepoAdminOrSite(access, repoId);
}

/**
 * `PUT /reach/teams/:teamId/grants/:repoId`: an org owner's, as main's needOwner had it: a team is
 * the owners' to arrange, so a repository's admin from outside the org can't hand one a role. A site
 * administrator through api too, as main counted one an owner (a restore's team grants).
 */
function putTeamGrant(
  access: Tenant.ContextAccess,
  teamId: number,
  repoId: number,
  grantRole: Role,
): void {
  const context = access.context;
  requireOrg(context);
  requireRepo(context, repoId);
  TenantAuth.requireOwnerOrAdmin(access);
  AuditActs.byCaller(access, Date.now(), () => {
    if (ReachSql.selectTeam(context.sql, teamId) === undefined)
      refuse(404, "not-found", "No such team");
    ReachSql.putTeamGrant(context.sql, repoId, teamId, grantRole);
    ReachAskersOps.changed(context);
  });
}

/** The team `slug` names, or 404: GitHub's paths name a team by its slug. */
function teamBySlug(context: Tenant.Context, slug: string): Team {
  requireOrg(context);
  return (
    ReachSql.selectTeamBySlug(context.sql, slug) ??
    refuse(404, "not-found", "No such team")
  );
}

/**
 * `GET /reach/team-slugs/:slug/grants/:repoId`: the team and its role on the repository, for anyone
 * inside the org (who read its teams); 404 for no such team, repository or grant.
 */
function teamGrantBySlug(
  access: Tenant.ContextAccess,
  slug: string,
  repoId: number,
): { readonly team: Team; readonly role: Role } {
  const context = access.context;
  requireOrg(context);
  TenantAuth.requireInside(access);
  requireRepo(context, repoId);
  const team = teamBySlug(context, slug);
  const role =
    ReachSql.selectTeamGrant(context.sql, repoId, team.teamId) ??
    refuse(404, "not-found", "The team has no grant on this repository");
  return { team, role };
}

function removeTeamGrant(
  access: Tenant.ContextAccess,
  teamId: number,
  repoId: number,
): void {
  const context = access.context;
  requireOrg(context);
  TenantAuth.requireOwner(access, "write");
  AuditActs.byCaller(access, Date.now(), () => {
    if (ReachSql.removeTeamGrant(context.sql, repoId, teamId))
      ReachAskersOps.changed(context);
  });
}

// ---- direct grants ----

/** Why a person can't bring their own agent to a repository (githost#648). */
type NotBrought =
  | "not-writer"
  | "admin-role"
  | "org-no"
  | "removed"
  | "taken-off"
  | "admin-set"
  | "too-many";

/**
 * Why the caller can't bring their own agent `agentId` here at `role` (githost#648), or null where they can:
 * a person, not an agent, holding at least write here, and at least `role`, on a credential that may write
 * its contents. Never admin, which only an administrator gives. Never while an administrator keeps the agent
 * out (shut_out; one its own side took off may come back, githost#898) or has set its role, and never past MAX_BROUGHT of theirs. Whose the agent is, the caller has checked; read
 * again with each write, after any await.
 */
function cannotBring(
  access: Tenant.ContextAccess,
  repoId: number,
  agentId: number,
  role: Role,
): NotBrought | null {
  const { sql } = access.context;
  const p = TenantAuth.principalOf(access);
  if (p.kind === "agent" || p.chain.length > 0) return "not-writer";
  if (TenantAuth.refusalWithin(access, p, repoId, "contents", "write") !== null)
    return "not-writer";
  const rank = TenantAuth.rankWithin(access, p, repoId, {
    public: false,
    direct: true,
  });
  if (rank < ReachSql.rankOf("write")) return "not-writer";
  if (role === "admin") return "admin-role";
  if (rank < ReachSql.rankOf(role)) return "not-writer";
  // The organization's no, for a repository that isn't public (writers_bring).
  if (
    !ReachSql.selectWritersBring(sql).allowed &&
    DirectorySql.selectRepo(sql, repoId)?.visibility !== "public"
  )
    return "org-no";
  if (ReachSql.shutOutBy(sql, repoId, agentId) === "administrator")
    return "removed";
  // A role an administrator set (or lowered) is theirs to change: only a row its person brought is the person's.
  if (
    ReachSql.selectAccess(sql, repoId, agentId) !== undefined &&
    !ReachSql.isBrought(sql, repoId, agentId)
  )
    return "admin-set";
  if (ReachSql.broughtElse(sql, repoId, p.id, agentId) >= ReachSql.MAX_BROUGHT)
    return "too-many";
  return null;
}

/**
 * An agent handing one below it a role it has here itself (githost#734), as it could by making it: at most its
 * own role now, never admin, on a credential that may write contents here. Never past a removal, and never
 * raising a role the agent has already, which somebody may have set lower on purpose: whoever administers the
 * repository does those. False for anyone else, who is judged as a giver of their own (requireGiver).
 */
function mayHandDown(
  access: Tenant.ContextAccess,
  repoId: number,
  accountId: number,
  path: string | null,
  role: Role,
): boolean {
  const p = TenantAuth.principalOf(access);
  if (p.kind !== "agent" || accountId === p.id || path === null) return false;
  if (!idsOf(path).includes(p.id)) return false;
  if (role === "admin") refuseBringing("admin-role");
  const { sql } = access.context;
  const level =
    ReachSql.rankOf(role) < ReachSql.rankOf("write") ? "read" : "write";
  if (
    TenantAuth.refusalWithin(access, p, repoId, "contents", level) !== null ||
    TenantAuth.rankWithin(access, p, repoId, { public: false, direct: true }) <
      ReachSql.rankOf(role)
  )
    refuse(
      403,
      "forbidden",
      "An agent hands down only what it has itself, and your role here is less than " +
        role,
    );
  const outBy = ReachSql.shutOutBy(sql, repoId, accountId);
  if (outBy !== null) refuseBringing(outBy === "own" ? "taken-off" : "removed");
  // What it holds here now, "all of" the owner's repositories included. 0: nothing, so this gives it one.
  const held = ReachSql.rankOn(sql, repoId, accountId, {
    public: false,
    direct: true,
  });
  if (held > 0 && held < ReachSql.rankOf(role))
    refuse(
      403,
      "forbidden",
      "This agent has a role here already, and only an administrator raises it",
    );
  return true;
}

/** A refusal for each reason, for whoever asked to bring the agent. */
function refuseBringing(why: NotBrought): never {
  switch (why) {
    case "not-writer":
      return refuse(
        403,
        "forbidden",
        "Only a repository admin may do this, or the agent's own person where they can write here",
      );
    case "admin-role":
      return refuse(
        403,
        "forbidden",
        "Only a repository admin gives an agent admin",
      );
    case "org-no":
      return refuse(
        403,
        "writers-cannot-bring",
        "This organization doesn't let people bring their own agents to its private or internal repositories: ask an administrator to give this one a role",
      );
    case "removed":
      return refuse(
        403,
        "agent-removed",
        "An administrator took this agent off here, so only an administrator can give it a role again",
      );
    case "taken-off":
      return refuse(
        403,
        "agent-removed",
        "This agent was taken off here by somebody it answers to, so only its person or an administrator gives it a role again",
      );
    case "admin-set":
      return refuse(
        403,
        "forbidden",
        "An administrator set this agent's role here, so only an administrator changes it",
      );
    case "too-many":
      return refuse(
        422,
        "too-many-brought",
        "You've brought " +
          String(ReachSql.MAX_BROUGHT) +
          " agents here: ask an administrator to give this one a role",
      );
  }
}

/**
 * `PUT /reach/access/:repoId/:accountId`: a direct grant, written at once. A person gains access only by accepting,
 * as on GitHub: a grant to a person who holds no direct grant here yet and isn't a member of the owning org is
 * refused (422 `invite-them`), so it goes through an invitation. Changing a person's existing grant and granting an
 * org member stay direct. An agent is granted directly only when its owner is the caller or the repository's owner:
 * anyone else's agent is invited, and its owner answers for it, so nobody's agent is put to work in a repository its
 * owner didn't agree to. A token that manages this organization's agents gives roles by requireAgentsRole instead of
 * a repository admin's authority. The agent's own person, writing here and not administering, may bring it
 * (githost#648): at most their own role, never admin, within their limits, never past a removal (cannotBring).
 * An agent above it hands down what it has here (mayHandDown).
 * A limit the change leaves out stays as it is. Answers the grant in force.
 */
async function putAccess(
  access: Tenant.ContextAccess,
  repoId: number,
  accountId: number,
  change: GrantChange,
): Promise<GrantPut> {
  const context = access.context;
  const { sql } = context;
  /**
   * An administrator, or the organization's agents token; else, for the agent's own person who writes here,
   * the person themselves (`brought`), judged once whose the agent is is known (requireBringer).
   */
  const requireGiver = (): number | null => {
    requireRepo(context, repoId);
    const agentsOrg = TenantAuth.principalOf(access).token?.agentsOrg ?? null;
    if (agentsOrg !== null) {
      requireAgentsRole(access, repoId, accountId, change.role);
      return null;
    }
    try {
      TenantAuth.requireRepoAdmin(access, repoId);
      return null;
    } catch (error) {
      // A 404 stays one: whoever can't see the repository is told nothing more.
      if (!(error instanceof HttpError) || error.status !== 403) throw error;
      if (!isAgentId(accountId)) throw error;
      return TenantAuth.principalOf(access).id;
    }
  };
  /** The writers' path (githost#648): only for an agent of the caller's own, and as cannotBring allows. */
  const requireBringer = (
    brought: number | null,
    homeId: number | null,
  ): void => {
    if (brought === null) return;
    if (homeId !== brought) refuseBringing("not-writer");
    const why = cannotBring(access, repoId, accountId, change.role);
    if (why !== null) refuseBringing(why);
  };
  /**
   * An agent is given a role directly only where it answers to the caller or the repository's owner. Another
   * owner's agent that already holds a row here, brought by its person (githost#648) or let in by its owner
   * accepting an invitation, has its role changed directly: its owner agreed to it working here. Newly giving one a role is an invitation.
   */
  const requireTheirs = (homeId: number | null): void => {
    if (
      homeId === null ||
      (homeId !== TenantAuth.principalOf(access).id &&
        homeId !== ReachSql.repoOwner(sql, repoId)?.ownerId &&
        ReachSql.selectAccess(sql, repoId, accountId) === undefined)
    )
      refuse(
        422,
        "invite-them",
        "Another owner's agent gains access by its owner accepting an invitation: invite it",
      );
  };
  const brought = requireGiver();
  if (
    !isAgentId(accountId) &&
    ReachSql.selectAccess(sql, repoId, accountId) === undefined &&
    !(
      ReachSql.repoOwner(sql, repoId)?.kind === "Organization" &&
      ReachSql.selectMember(sql, accountId) !== undefined
    )
  )
    refuse(
      422,
      "invite-them",
      "A person gains access to a repository by accepting an invitation: invite them",
    );
  if (isAgentId(accountId) && TenantAuth.principalOf(access).id === accountId)
    refuse(
      403,
      "forbidden",
      "An agent never changes its own access: its owner, an agent above it or an organization owner does",
    );
  const home = await agentHomeToLearn(context, accountId);
  const path = await AccessSetOps.pathOf(context, accountId);
  if (
    brought !== null &&
    mayHandDown(access, repoId, accountId, path, change.role)
  )
    // Nothing is awaited since: judged with the write.
    return writeAccess(
      access,
      repoId,
      accountId,
      withinBringer(sql, repoId, brought, accountId, change, true),
      home,
      path,
    );
  if (isAgentId(accountId)) {
    const homeId = agentOwner(context, accountId, home);
    requireTheirs(homeId);
    requireBringer(brought, homeId);
  }
  // After the await: the repository and the caller's standing are read again, with the write.
  const bringer = requireGiver();
  if (isAgentId(accountId)) {
    const homeId = agentOwner(context, accountId, home);
    requireTheirs(homeId);
    requireBringer(bringer, homeId);
  }
  if (bringer === null)
    return writeAccess(access, repoId, accountId, change, home, path);
  return writeAccess(
    access,
    repoId,
    accountId,
    withinBringer(sql, repoId, bringer, accountId, change, false),
    home,
    path,
    undefined,
    bringer,
  );
}

/**
 * A role a person brings their agent at, or an agent hands down (`handsDown`), within the giver's own limits
 * here (githost#648): a limit they name lies inside theirs, or it's refused. One they leave out stays as the
 * agent has it, or is theirs where it has none. An agent never lifts or widens a limit the one below it has,
 * which an administrator may have set (githost#734).
 */
function withinBringer(
  sql: SqlStorage,
  repoId: number,
  giverId: number,
  accountId: number,
  change: GrantChange,
  handsDown: boolean,
): GrantChange {
  // The giver's own row alone: an invitation they haven't accepted gives their agent nothing.
  const own = ReachSql.selectAccess(sql, repoId, giverId);
  const has = ReachSql.limitsInForce(sql, repoId, accountId, Date.now());
  const inside = (
    asked: readonly string[] | null,
    limit: readonly string[] | null,
  ): boolean =>
    limit === null ||
    (asked !== null && asked.every((pattern) => limit.includes(pattern)));
  const within = (
    asked: readonly string[] | null | undefined,
    held: readonly string[] | null,
    theirs: readonly string[] | null,
    name: string,
  ): readonly string[] | null | undefined => {
    if (asked === undefined && theirs !== null) {
      if (inside(theirs, held)) return undefined;
      refuse(
        403,
        "forbidden",
        "This agent is kept to other " +
          name +
          " here than you are: name the ones it may have",
      );
    }
    // Everything, asked for or left out, is all the giver has.
    const given = asked ?? held;
    if (!inside(given, held))
      refuse(
        403,
        "forbidden",
        "Your own " +
          name +
          " here don't reach that far, so your agent's can't (a narrower one inside yours isn't taken yet: name one of yours)",
      );
    if (handsDown && !inside(given, theirs))
      refuse(
        403,
        "forbidden",
        "This agent is kept to fewer " +
          name +
          " here, and only an administrator widens that",
      );
    return given;
  };
  return {
    ...change,
    refs: within(
      change.refs,
      ReachSql.patterns(own?.refs ?? null),
      has.refs,
      "refs",
    ),
    paths: within(
      change.paths,
      ReachSql.patterns(own?.paths ?? null),
      has.paths,
      "paths",
    ),
  };
}

/**
 * `POST /reach/named`: the repositories a person names as they make an agent, given to it at once, each as
 * putAccess gives one, by what the person's own credential may do there now (githost#648). One it may not is
 * left out and said, never the rest. Only for an agent of the person's own, or of this organization's while they
 * own it. "all" is this owner's every repository, those made later included (putAgentAll).
 */
async function giveNamed(
  access: Tenant.ContextAccess,
  body: NamedBody,
): Promise<NamedAnswer> {
  const { context } = access;
  const { agentId, role, repos, making, checkFor } = body;
  if (repos === "all") {
    TenantAuth.requireOwner(access, "write");
    if (agentId !== null) await putAgentAll(access, agentId, role, making);
    return { refused: [] };
  }
  if (repos.length > MAX_BULK_GRANTS)
    refuse(
      422,
      "too-many-grants",
      "At most " + String(MAX_BULK_GRANTS) + " repositories",
    );
  // Held per repository it names (the route's `each`).
  countItems(repos.length);
  const p = TenantAuth.principalOf(access);
  if (p.kind === "agent")
    refuse(403, "forbidden", "An agent hands down only what it has itself");
  /** Where the person writes and doesn't administer, they bring it themselves (githost#648). */
  const brings = new Set<number>();
  const judged = (): NamedAnswer => {
    brings.clear();
    const refused = repos.flatMap((repoId): NamedAnswer["refused"] => {
      const why = TenantAuth.notAdministered(access, repoId);
      if (why !== "not-admin") return why === null ? [] : [{ repoId, why }];
      // A new agent has no removal and nothing brought yet: 0 stands for it while asking.
      const not = cannotBring(access, repoId, agentId ?? checkFor ?? 0, role);
      if (not === null) {
        brings.add(repoId);
        return [];
      }
      return [
        {
          repoId,
          why:
            not === "removed" ||
            not === "admin-set" ||
            not === "too-many" ||
            not === "org-no"
              ? not
              : "not-admin",
        },
      ];
    });
    return { refused };
  };
  if (agentId === null) return judged();
  const home = await agentHomeToLearn(context, agentId);
  const owner = agentOwner(context, agentId, home);
  // Theirs, or this organization's while they own it.
  if (
    !isAgentId(agentId) ||
    (owner !== p.id &&
      !(owner === context.entity.tenantId && TenantAuth.isOwner(access, p)))
  )
    refuse(
      422,
      "invite-them",
      "This agent answers to somebody else: invite it",
    );
  const path = await AccessSetOps.pathOf(context, agentId);
  // Judged after the awaits, with the writes: nothing comes between.
  const answer = judged();
  const kept = new Set(answer.refused.map((r) => r.repoId));
  for (const repoId of repos)
    if (!kept.has(repoId))
      if (brings.has(repoId))
        writeAccess(
          access,
          repoId,
          agentId,
          withinBringer(context.sql, repoId, p.id, agentId, { role }, false),
          home,
          path,
          undefined,
          p.id,
          undefined,
          making,
        );
      else
        writeAccess(
          access,
          repoId,
          agentId,
          { role },
          home,
          path,
          undefined,
          undefined,
          undefined,
          making,
        );
  return answer;
}

/**
 * `POST /reach/agents/:accountId/within` (auth `reach`): whether a token that manages this organization's agents
 * may hold what agent `accountId` does, as whoever has the agent's own token would: every role it holds here is one
 * the token could give, and it holds none at another owner's, which the token never could.
 */
const agentWithin = (
  context: Tenant.Context,
  accountId: number,
  token: Pick<ClaimsToken, "scopes" | "repos">,
): { readonly within: boolean } => ({
  within:
    withinToken(context, accountId, token) &&
    AccessSetSql.tenantsOf(context.sql, accountId).every(
      (tenantId) => tenantId === context.entity.tenantId,
    ),
});

/** Whether every role agent `accountId` holds here is one `token` could have given it. */
const withinToken = (
  context: Tenant.Context,
  accountId: number,
  token: Pick<ClaimsToken, "scopes" | "repos">,
): boolean =>
  !ReachSql.holdsBeyond(
    context.sql,
    accountId,
    token.repos === "all" ? null : token.repos,
    tokenRole(token.scopes),
  );

/**
 * A role given on a token that manages an organization's agents ("agents: write"): at most what the token's own
 * permissions amount to (lib's tokenRole) and never admin, on a repository the token names, to an agent of this
 * organization that holds nothing here past the token, while its person owns the organization (this Tenant's row,
 * now), so is an admin of its every repository. Never a person, another owner's agent, or one that already holds
 * admin here: a leaked token must not bring anyone in, nor change who runs the repository. It needs no
 * `administration`; with it, it does here only what it would without.
 */
function requireAgentsRole(
  access: Tenant.ContextAccess,
  repoId: number,
  accountId: number,
  role: Role,
): void {
  const { sql } = access.context;
  const caller = TenantAuth.principalOf(access);
  const { token } = caller;
  if (
    token === null ||
    caller.kind !== "user" ||
    access.context.entity.kind !== "Organization" ||
    token.agentsOrg !== access.context.entity.tenantId ||
    !TenantAuth.isOwner(access, caller)
  )
    return TenantAuth.forbidden(
      "This token gives roles only to its organization's agents, while its person owns the organization",
    );
  TenantAuth.requireWithin(access, caller, repoId, "metadata", "read");
  // Only an agent homed here has a standing here: auth tells each one's owner's Tenant.
  const standing = isAgentId(accountId)
    ? ReachSql.selectStanding(sql, accountId)
    : undefined;
  if (standing === undefined)
    return TenantAuth.forbidden(
      "This token gives roles only to the organization's own agents",
    );
  if (
    standing.state !== "live" ||
    !withinToken(access.context, accountId, token)
  )
    return TenantAuth.forbidden(
      "This agent holds a role past what this token may give, or it's revoked",
    );
  const beyond = beyondToken(token, { role, repos: [repoId] });
  if (beyond.length > 0)
    return TenantAuth.forbidden(
      "This token can't give that (" + beyond.join(", ") + ")",
    );
  if (
    role === "admin" ||
    ReachSql.selectAccess(sql, repoId, accountId)?.role === "admin"
  )
    return TenantAuth.forbidden(
      "This token never gives admin, and changes no one who is an admin",
    );
}

/**
 * `GET /reach/repos/:repoId/grants`: a page of the direct grants as they're written, what a restore puts
 * back, by account id: a repository admin's, or a site administrator's.
 */
function grants(
  access: Tenant.ContextAccess,
  repoId: number,
  after: number,
  limit: number,
  deleted: boolean,
): GrantsAnswer {
  const { context } = access;
  requireReader(access, repoId, deleted);
  // Each grant as it holds now, never the withdrawal marks (a restore makes none): a row a live mark
  // withdraws is left out, and one a mark caps carries its cap. The cursor is the last row read, so a
  // page with rows left out still leads to the next.
  const rows = ReachSql.listAccess(context.sql, repoId, after, limit);
  const last = rows.at(-1);
  return {
    grants: rows.flatMap((r) => {
      const role = ReachSql.roleAt(r.rank);
      return role === null
        ? []
        : [
            {
              accountId: r.accountId,
              role,
              refs: ReachSql.patterns(r.refs),
              paths: ReachSql.patterns(r.paths),
              giverRoot: r.giverRoot,
            },
          ];
    }),
    next: rows.length === limit && last !== undefined ? last.accountId : null,
  };
}

/**
 * `GET /reach/repos/:repoId/shut-out`: a page of the agents kept out of it, by account id, for its
 * export: a repository admin's, or a site administrator's.
 */
function shutOutOf(
  access: Tenant.ContextAccess,
  repoId: number,
  after: number,
  limit: number,
  deleted: boolean,
): ShutOutAnswer {
  const { context } = access;
  requireReader(access, repoId, deleted);
  const accountIds = ReachSql.listShutOut(context.sql, repoId, after, limit);
  return {
    accountIds,
    next: accountIds.length === limit ? (accountIds.at(-1) ?? null) : null,
  };
}

/**
 * `PUT /reach/by-admin/access/:repoId/:accountId` (S(api, admin), for a site administrator): the grant
 * written without the invitation a person new to the repository or
 * another owner's agent would otherwise need. An agent's home is learned as putAccess learns it (1).
 */
async function putAccessByAdmin(
  access: Tenant.ContextAccess,
  repoId: number,
  accountId: number,
  grant: GrantPut,
): Promise<void> {
  const { context } = access;
  requireRepo(context, repoId);
  const home = await agentHomeToLearn(context, accountId);
  const path = await AccessSetOps.pathOf(context, accountId);
  writeAccess(access, repoId, accountId, grant, home, path);
}

/**
 * `PUT /reach/access/:repoId/:accountId` from a program's start (S(auth, program), `personId` the one who
 * pressed it): the lead's role, write and no more, on a repository here. The person must own this Tenant's
 * account or be an owner of its organization, and the lead be that same account's own agent: anything else a
 * person may give, they give by hand. Judged again after the last await, in the write's own step. The entry
 * joins the press's act.
 */
async function putAccessByProgram(
  access: Tenant.ContextAccess,
  repoId: number,
  accountId: number,
  start: { readonly personId: number; readonly cause: Audit.Cause },
): Promise<GrantPut> {
  const { context } = access;
  const { sql, entity } = context;
  const requireStart = (home: number | null): void => {
    requireRepo(context, repoId);
    const owns =
      entity.kind === "User"
        ? start.personId === entity.tenantId
        : ReachSql.selectMember(sql, start.personId)?.role === "owner";
    // As a stranger is answered: whoever doesn't own it is told nothing.
    if (!owns) refuse(404, "not-found", "Not Found");
    if (
      !isAgentId(accountId) ||
      agentOwner(context, accountId, home) !== entity.tenantId
    )
      refuse(
        403,
        "forbidden",
        "A program's start gives a role only to its own lead",
      );
  };
  requireRepo(context, repoId);
  const home = await agentHomeToLearn(context, accountId);
  const path = await AccessSetOps.pathOf(context, accountId);
  requireStart(home);
  return writeAccess(
    access,
    repoId,
    accountId,
    { role: "write" },
    home,
    path,
    "program-started",
    undefined,
    start.cause,
    // The start made it moments ago, and its first session, the next step, tells it what it has.
    true,
  );
}

/**
 * A direct grant written, a limit `change` leaves out kept as it stands, and its grantee's home
 * told, in one transaction. It replaces an invitation they have waiting here, whose limits count as
 * standing: accepting that one later would undo this. Answers the grant.
 */
function writeAccess(
  access: Tenant.ContextAccess,
  repoId: number,
  accountId: number,
  change: GrantChange,
  home: number | null,
  path: string | null,
  why?: Audit.Why,
  /**
   * Its own person, bringing it while writing here and not administering (githost#648). Judged again here, in
   * the write's own synchronous step: never past an administrator's removal, which only an administrator lifts.
   */
  broughtBy?: number,
  /** The act it's part of, begun elsewhere (a program's press): the entry joins it, and names who pressed. */
  cause?: Audit.Cause,
  /** The agent is being made with it: no news to it (reach-agent-told-ops.ts). */
  making = false,
): GrantPut {
  const { context } = access;
  const { sql } = context;
  const now = Date.now();
  if (broughtBy !== undefined) {
    const why = cannotBring(access, repoId, accountId, change.role);
    if (why !== null) refuseBringing(why);
  }
  const write = (): GrantPut => {
    // Newly given only: one that stands already is still changed or taken away.
    if (standingGrant(sql, repoId, accountId) === null)
      refuseBlocked(context, accountId, home);
    const { was, ...asked } = change;
    const whole = withLimits(
      asked,
      ReachSql.limitsInForce(sql, repoId, accountId, now),
    );
    const grant =
      was === undefined
        ? whole
        : changedFrom(was, whole, standingGrant(sql, repoId, accountId));
    if (home !== null) ReachSql.putAgentHome(sql, accountId, home);
    const invite = ReachSql.removeRepoInvitationOf(sql, repoId, accountId);
    if (invite !== undefined)
      ViewsOps.uninvited(context, accountId, invite, now);
    // Its role there until now: its own row's, else what "all of" gives.
    const all = AccessSetSql.selectAgentAll(sql, accountId);
    const stood = standingGrant(sql, repoId, accountId);
    const before =
      stood?.role ??
      (ReachSql.isShutOut(sql, repoId, accountId) ? null : all?.role) ??
      null;
    // GitHub's `member` is about the direct grant alone.
    const from = stood?.role ?? null;
    const givenAt = AccessSetSql.timeAfterMarks(sql, now);
    const root = giverRoot(access);
    ReachSql.putAccess(
      sql,
      repoId,
      accountId,
      grant,
      givenAt,
      root,
      broughtBy ?? null,
    );
    if (root === null) ReachSql.setMadeGiven(sql, repoId);
    // An agent's row carries its path and when it was given (docs/contributing/access.md); lowered, what it
    // gave the agents below goes down with it, in this act.
    if (isAgentId(accountId)) {
      AccessSetSql.stampAccess(sql, repoId, accountId, path, givenAt);
      if (ReachSql.rankOf(before) > ReachSql.rankOf(grant.role))
        AccessSetOps.cascadeFrom(
          context,
          repoId,
          path,
          grant.role,
          now,
          all !== undefined,
        );
      AccessSetOps.limitBelow(
        context,
        repoId,
        accountId,
        path,
        { refs: stood?.refs ?? null, paths: stood?.paths ?? null },
        grant,
        now,
      );
    }
    ReachToldOps.queue(
      access,
      repoId,
      { accountId, from, to: grant.role },
      now,
      making,
    );
    if (from !== grant.role)
      ReachPersonToldOps.queue(context, {
        accountId,
        changed: { kind: "repo", repoId, from },
        by: ReachToldOps.actorOf(access)?.accountId ?? null,
        at: now,
      });
    if (!isAgentId(accountId))
      narrowedFor(access, repoId, accountId, stood, grant, now);
    ReachAskersOps.changed(context);
    ViewsOps.standingChanged(context, accountId, now);
    ViewsOps.grantChanged(context, repoId, accountId, grant.role, now);
    ReachLoginsOps.joined(context, now);
    return grant;
  };
  return cause === undefined || why === undefined
    ? AuditActs.byCaller(access, now, write, why, repoId)
    : AuditActs.following(context, now, why, write, cause);
}

/**
 * A person's branches or folders here changed and still limit them: each agent they brought here works within
 * them as they stand, so it hears what it now covers (githost#648). Its own row says nothing of it, so nothing
 * else would tell it. One message here; the drain tells each agent (`told/brought-limits`). Only where the
 * person kept a role: a removal ends the agent's work here its own way (githost#686).
 */
function narrowedFor(
  access: Tenant.ContextAccess,
  repoId: number,
  personId: number,
  stood: GrantPut | null,
  grant: GrantPut,
  now: number,
): void {
  if (stood === null) return;
  if (grant.refs === null && grant.paths === null) return;
  if (sameScope(stood.refs, grant.refs) && sameScope(stood.paths, grant.paths))
    return;
  if (!ReachSql.hasBrought(access.context.sql, repoId, personId)) return;
  ReachAgentToldOps.queueNarrowed(access.context, {
    repoId,
    person: personId,
    refs: grant.refs,
    paths: grant.paths,
    by: ReachToldOps.actorOf(access)?.accountId ?? null,
    at: now,
  });
}

/** Whether two limits are the same patterns, in any order. */
function sameScope(
  a: readonly string[] | null,
  b: readonly string[] | null,
): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((x, i) => x === right[i]);
}

/** The direct grant stored for an account, or null. */
function standingGrant(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): GrantPut | null {
  const row = ReachSql.selectAccess(sql, repoId, accountId);
  return row === undefined
    ? null
    : {
        role: row.role,
        refs: ReachSql.patterns(row.refs),
        paths: ReachSql.patterns(row.paths),
      };
}

/**
 * `asked`, from someone who was looking at `was`, over what's `stored` now: a part they left alone
 * stays as stored, and one changed on both sides is refused, as is a grant given or taken away since.
 */
function changedFrom(
  was: GrantPut | null,
  asked: GrantPut,
  stored: GrantPut | null,
): GrantPut {
  if (was === null && stored === null) return asked;
  if (was === null || stored === null)
    return refuse(
      409,
      "access-changed",
      stored === null
        ? "Their access here was removed meanwhile"
        : "They have access here already",
    );
  const same = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) === JSON.stringify(b);
  const part = <K extends keyof GrantPut>(k: K): GrantPut[K] => {
    if (same(asked[k], was[k])) return stored[k];
    if (same(stored[k], was[k]) || same(stored[k], asked[k])) return asked[k];
    return refuse(
      409,
      "access-changed",
      "Someone else changed their access here meanwhile",
    );
  };
  return { role: part("role"), refs: part("refs"), paths: part("paths") };
}

/**
 * Where an agent is giving a role, the first agent of its tree (the one a person made); else null. A front
 * acting on the agent's own seal is that agent: mcp's set_access gives no other way.
 */
function giverRoot(access: Tenant.ContextAccess): number | null {
  if (!TenantAuth.actsAsPrincipal(access)) return null;
  const p = TenantAuth.principalOf(access);
  return rootOf([p.id, ...p.chain]);
}

/** The first agent of a tree, from one of its agents and its chain: the one a person made. */
function rootOf(accounts: readonly number[]): number | null {
  return accounts.filter((id) => isAgentId(id)).at(-1) ?? null;
}

/** `asked` with each limit it leaves out as it stands; null lifts one. */
function withLimits<T extends Pick<GrantChange, "refs" | "paths">>(
  asked: T,
  inForce: Pick<GrantPut, "refs" | "paths">,
): T & Pick<GrantPut, "refs" | "paths"> {
  return {
    ...asked,
    refs: asked.refs === undefined ? inForce.refs : asked.refs,
    paths: asked.paths === undefined ? inForce.paths : asked.paths,
  };
}

/**
 * The home of another owner's agent this Tenant knows nothing of yet, from the directory's id
 * blocks (one read), so its grants here reach its home's views; null when it's known already, when
 * it isn't an agent, or when the directory has no block for it.
 */
async function agentHomeToLearn(
  context: Tenant.Context,
  accountId: number,
): Promise<number | null> {
  if (
    !isAgentId(accountId) ||
    DirectorySql.selectAccount(context.sql, accountId) !== undefined ||
    ReachSql.selectAgentHome(context.sql, accountId) !== null
  )
    return null;
  const owners = await ownersOfAgents(context.directory, [accountId]);
  return owners.get(accountId) ?? null;
}

/**
 * Who may take a role away here: the repository's administrators; a person, their own, which is leaving, as on
 * GitHub (one with none here hears what anybody would); and for an agent, anyone it answers to:
 * its person or an agent between them, on their own credential (githost#686). It's the same set that may
 * stop it (auth's tree: its person, its organization's owners, who administer every repository here, and
 * its chain). Taking away only narrows, and the agent's own makers decide what it works on, so they needn't
 * administer the repository. The path is this Tenant's copy, not live: after a reassign, a former maker can
 * narrow the agent until the copy moves, which only ever takes away. An agent whose makers aren't known
 * here is left to the administrators.
 *
 * A repository the caller can't see is answered as one that isn't here (404), whatever their token leaves out,
 * unless an agent that answers to them has something here to lose: "done" would say that it's here.
 */
function requireMayRemove(
  access: Tenant.ContextAccess,
  repoId: number,
  accountId: number,
  path: string | null,
): void {
  const p = TenantAuth.principalOf(access);
  if (
    p.kind === "user" &&
    p.id === accountId &&
    ReachSql.selectAccess(access.context.sql, repoId, accountId) !== undefined
  ) {
    TenantAuth.requireWithin(access, p, repoId, "administration", "write");
    return;
  }
  const above =
    path === null ? [] : idsOf(path).filter((id) => id !== accountId);
  const theirs = isAgentId(accountId) && above.includes(p.id);
  if (
    !TenantAuth.isOwner(access, p) &&
    TenantAuth.rankWithin(access, p, repoId, { public: true, direct: true }) ===
      0 &&
    !(theirs && hasToLose(access.context.sql, repoId, accountId))
  )
    TenantAuth.notFound();
  if (!theirs) {
    TenantAuth.requireRepoAdmin(access, repoId);
    return;
  }
  if (p.kind !== "agent") TenantAuth.requireFullCredential(p);
}

/**
 * Whether taking `accountId` off this repository takes anything: its role, an invitation, or what "all of" gives it
 * here, which is at most what each of its makers has: having "all of" alone would say that the repository is here.
 */
const hasToLose = (
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): boolean => {
  if (
    ReachSql.selectAccess(sql, repoId, accountId) !== undefined ||
    ReachSql.isInvitedTo(sql, repoId, accountId)
  )
    return true;
  // With no chain known here yet, nothing says what its person has, so "all of" counts for nothing.
  const chain = DirectorySql.selectChain(sql, accountId);
  return (
    chain !== null &&
    ReachSql.chainRankOn(sql, repoId, [accountId, ...chain], {
      public: false,
      direct: true,
    }) > 0
  );
};

/** Whether the caller holds a role on this repository, its being public left out. */
const hasRole = (access: Tenant.ContextAccess, repoId: number): boolean =>
  TenantAuth.rankWithin(access, TenantAuth.principalOf(access), repoId, {
    public: false,
    direct: true,
  }) > 0;

/**
 * `DELETE /reach/access/:repoId/:accountId`: a direct grant withdrawn, and an invitation they have
 * waiting here, as on GitHub, so they can't accept their way back in. From an agent, the repository
 * is withdrawn from every agent it made too, in the same act (docs/contributing/access.md): one mark at its
 * path, and the cascade queued. The grantee's home the change goes to (null: none), which the route
 * delivers to before it answers, so the home stops listing the repository at once (main's
 * hideRemoved).
 */
async function removeAccess(
  access: Tenant.ContextAccess,
  repoId: number,
  accountId: number,
): Promise<number | null> {
  const context = access.context;
  const path = isAgentId(accountId)
    ? (AccessSetSql.selectAccessPath(context.sql, repoId, accountId)
        ?.creatorPath ?? (await AccessSetOps.pathOf(context, accountId)))
    : null;
  // After the await: the caller's standing is read with the write.
  requireMayRemove(access, repoId, accountId, path);
  return AuditActs.byCaller(access, Date.now(), (): number | null => {
    const now = Date.now();
    const invite = ReachSql.removeRepoInvitationOf(
      context.sql,
      repoId,
      accountId,
    );
    const told =
      invite === undefined
        ? null
        : ViewsOps.uninvited(context, accountId, invite, now);
    const from =
      ReachSql.selectAccess(context.sql, repoId, accountId)?.role ?? null;
    const taken = ReachSql.removeAccess(context.sql, repoId, accountId);
    const held = taken !== undefined;
    const all =
      isAgentId(accountId) &&
      AccessSetSql.selectAgentAll(context.sql, accountId) !== undefined;
    // Its own side taking off what its person brought, or an agent with no role here, as when they take it off
    // twice: they may bring it back (githost#898). A role an administrator set isn't theirs to lift by taking
    // it off and bringing the agent at another.
    const byOwn =
      (taken === undefined ? !all : taken.broughtBy !== null) &&
      path !== null &&
      idsOf(path).includes(TenantAuth.principalOf(access).id);
    ReachToldOps.queue(access, repoId, { accountId, from, to: null }, now);
    if (from !== null)
      ReachPersonToldOps.queue(context, {
        accountId,
        changed: { kind: "repo", repoId, from },
        by: ReachToldOps.actorOf(access)?.accountId ?? null,
        at: now,
      });
    // An agent is kept out (shut_out) until someone gives it a role here: "all of", its roles sent
    // again and a copy of its maker's rows still to run give it nothing back. So one that holds nothing
    // yet is too, since that copy may be on its way, where whoever takes it out has a role here: with none, its
    // maker has none to copy, and the row would be a stranger's to add. Below one with "all of", those holding
    // "all of" are kept out too.
    const keptOut =
      isAgentId(accountId) &&
      (held || all || hasRole(access, repoId)) &&
      ReachSql.shutOut(context.sql, repoId, accountId, byOwn);
    if (!held && !keptOut) return told;
    const excepts = all;
    if (isAgentId(accountId))
      AccessSetOps.cascadeFrom(context, repoId, path, null, now, excepts);
    ReachAskersOps.changed(context);
    ViewsOps.grantChanged(context, repoId, accountId, null, now);
    return ViewsOps.standingChanged(context, accountId, now);
  });
}

/**
 * `PUT /reach/agents/:accountId/all`: one of this owner's agents given "all of <owner>'s
 * repositories" at `role` (docs/contributing/access.md), covering repositories made later: one row. The owner
 * (the person, or an organization's owner) on a full credential; never the agent itself. Lowered,
 * what it gave the agents below goes down with it, in the same act. Calls: the directory once, for
 * its path, when this Tenant doesn't hold its tree.
 */
async function putAgentAll(
  access: Tenant.ContextAccess,
  accountId: number,
  role: Role,
  /** The agent is being made with it, so it isn't told (reach-agent-told-ops.ts). */
  making = false,
): Promise<AccessSetSql.AgentAllRow> {
  const { context } = access;
  const requireGiver = (): void => {
    const caller = TenantAuth.requireOwner(access, "write");
    if (caller.id === accountId)
      refuse(403, "forbidden", "An agent never changes its own access");
  };
  requireGiver();
  if (
    !isAgentId(accountId) ||
    agentOwner(context, accountId, null) !== context.entity.tenantId
  )
    refuse(
      422,
      "not-an-agent",
      "All of an owner's repositories is given to the owner's own agents: give another a repository",
    );
  const path = await AccessSetOps.pathOf(context, accountId);
  if (path === null)
    return refuse(
      503,
      "path-unknown",
      "This agent's makers aren't known here yet: try again in a minute",
    );
  requireGiver();
  return AuditActs.byCaller(access, Date.now(), () => {
    const now = Date.now();
    const before = AccessSetSql.selectAgentAll(context.sql, accountId);
    if (before === undefined) refuseBlocked(context, accountId, null);
    const row = AccessSetSql.putAgentAll(
      context.sql,
      accountId,
      role,
      path,
      now,
      giverRoot(access),
    );
    if (
      before !== undefined &&
      AccessSetSql.rankOf(before.role) > AccessSetSql.rankOf(role)
    )
      AccessSetOps.withdrawBelow(context, 0, path, role, now);
    if (!making)
      ReachAgentToldOps.queue(context, {
        repoId: null,
        accountId,
        from: before?.role ?? null,
        to: role,
        by: TenantAuth.principalOf(access).id,
        at: now,
      });
    ReachAskersOps.changed(context);
    ViewsOps.standingChanged(context, accountId, now);
    return row;
  });
}

/**
 * Who may take "all of" from an agent, and see who below loses what by it: the owner (the person, or an
 * organization's owner), and any agent above it, as on one repository (requireMayRemove): taking away only narrows,
 * and an agent's makers decide what it works on. Never the agent itself. A credential kept to some repositories
 * says nothing of all of them, so it doesn't do this. `path`: the agent's here.
 */
function requireMayTakeAll(
  access: Tenant.ContextAccess,
  accountId: number,
  path: string | null,
): ReturnType<typeof TenantAuth.principalOf> {
  const p = TenantAuth.principalOf(access);
  if (p.id === accountId)
    refuse(403, "forbidden", "An agent never changes its own access");
  const above =
    p.kind === "agent" &&
    isAgentId(accountId) &&
    path !== null &&
    idsOf(path).includes(p.id);
  if (!above) return TenantAuth.requireOwner(access, "write");
  if (p.token !== null && p.token.repos !== "all")
    refuse(
      403,
      "forbidden",
      "This token is kept to some repositories, and this is about all of them",
    );
  return p;
}

/** An agent's path for its "all of" here: its row's, else found (the directory, 1, where this Tenant can't say). */
const allPath = async (
  context: Tenant.Context,
  accountId: number,
): Promise<string | null> =>
  AccessSetSql.selectAgentAll(context.sql, accountId)?.creatorPath ??
  (await AccessSetOps.pathOf(context, accountId));

/**
 * `DELETE /reach/agents/:accountId/all`: "all of <owner>'s repositories" taken from an agent, and
 * what it held by that from every agent below it, in the same act (one mark on every repository here). Its own
 * collaborator rows stay, and so do those below it on the same repositories. Whether it had one.
 */
async function removeAgentAll(
  access: Tenant.ContextAccess,
  accountId: number,
): Promise<boolean> {
  const { context } = access;
  const path = await allPath(context, accountId);
  // After the await: the caller's standing is read with the write.
  const caller = requireMayTakeAll(access, accountId, path);
  return AuditActs.byCaller(access, Date.now(), () => {
    const now = Date.now();
    const held = AccessSetSql.deleteAgentAll(context.sql, accountId);
    if (held === undefined) return false;
    if (path !== null) AccessSetOps.withdrawBelow(context, 0, path, null, now);
    ReachAgentToldOps.queue(context, {
      repoId: null,
      accountId,
      from: held.role,
      to: null,
      by: caller.id,
      at: now,
    });
    ReachAskersOps.changed(context);
    ViewsOps.standingChanged(context, accountId, now);
    return true;
  });
}

/** Agents a page of losing() looks at. */
const LOSING_PAGE = 50;
/** Repositories losing() counts for one agent, at most. */
const LOSING_COUNTED = 100;
/** Repositories losing() names, of those that go and of those that stay, at most each. */
const LOSING_NAMED = 20;

/** The same losers by repository, and what the agent itself keeps. */
function losingBy(
  { sql }: Tenant.Context,
  accountId: number,
  goes: readonly (readonly number[])[],
): LosingBy {
  const agents = new Map<number, number>();
  for (const id of goes.flat()) agents.set(id, (agents.get(id) ?? 0) + 1);
  // The most agents first, and otherwise the repository made first.
  const most = [...agents]
    .toSorted(([a], [b]) => a - b)
    .toSorted(([, a], [, b]) => b - a);
  const loses = most.slice(0, LOSING_NAMED).flatMap(([id, n]) => {
    const repo = DirectorySql.selectRepoFull(sql, id);
    return repo === undefined ? [] : [{ name: repo.name, agents: n }];
  });
  const kept = AccessSetSql.namesOfOwnRows(sql, accountId, LOSING_NAMED + 1);
  return {
    loses,
    more: Math.max(0, most.length - LOSING_NAMED),
    keeps: kept.slice(0, LOSING_NAMED).toSorted(),
    keepsMore: kept.length > LOSING_NAMED,
  };
}

/**
 * `GET /reach/agents/:accountId/all/losing`: before "all of" is taken from an agent, who below it loses what
 * (removeAgentAll), for whoever may take it (githost#906). A page looks at LOSING_PAGE
 * agents and leaves out those that lose nothing, so one can be short, or empty, with more after it.
 */
async function losing(
  access: Tenant.ContextAccess,
  accountId: number,
  after: string | null,
): Promise<LosingAnswer> {
  const { context } = access;
  const { sql } = context;
  const path = await allPath(context, accountId);
  const caller = requireMayTakeAll(access, accountId, path);
  const all = AccessSetSql.selectAgentAll(sql, accountId);
  if (all === undefined)
    return {
      role: null,
      givenAt: null,
      agents: [],
      next: null,
      by: null,
      known: true,
    };
  const named = caller.kind !== "agent" && after === null;
  const known = AccessSetSql.pathless(sql, 0, 1).length === 0;
  const answer = { role: all.role, givenAt: all.givenAt };
  if (path === null)
    return {
      ...answer,
      agents: [],
      next: null,
      by: named ? losingBy(context, accountId, []) : null,
      known: false,
    };
  if (after !== null && !(after > path && after.startsWith(path)))
    refuse(400, "contract", "Bad cursor");
  const rows = AccessSetSql.losingBelow(
    sql,
    path,
    after,
    LOSING_PAGE,
    LOSING_COUNTED,
  );
  const losers = rows
    .map((r) => ({
      ...r,
      goes: JSON.parse(r.repoIds) as readonly number[],
    }))
    .filter((r) => r.role !== null || r.goes.length > 0);
  const ids = losers.map((r) => idsOf(r.path).at(-1) ?? 0);
  const names = new Map(
    DirectorySql.selectAccounts(sql, ids).map((a) => [a.accountId, a.login]),
  );
  return {
    ...answer,
    agents: losers.map((r, i) => ({
      accountId: ids[i] ?? 0,
      login: names.get(ids[i] ?? 0) ?? null,
      role: r.role,
      repositories: r.goes.length,
    })),
    next: rows.length === LOSING_PAGE ? (rows.at(-1)?.path ?? null) : null,
    by: named
      ? losingBy(
          context,
          accountId,
          losers.map((r) => r.goes),
        )
      : null,
    known,
  };
}

/** Agents a page of everywhere() has, at most. */
const EVERYWHERE_PAGE = 100;

/** An everywhere() cursor: `<rank>.<accountId>.<login lowered>`. */
function everywhereKey(cursor: string | null): ReachSql.EverywhereKey | null {
  if (cursor === null || cursor === "") return null;
  const m = /^([1-5])\.(\d+)\.(.*)$/.exec(cursor);
  const accountId = Number(m?.[2]);
  if (m === null || !Number.isSafeInteger(accountId))
    return refuse(400, "contract", "Bad cursor");
  return { rank: Number(m[1]), accountId, login: m[3] ?? "" };
}

/**
 * `GET /reach/everywhere`: the agents given a role on every repository here, those made later too, the highest role
 * first and then by login, with who made each and when it was given (githost#906); `working`, not the revoked. For
 * anyone inside.
 */
function everywhere(
  access: Tenant.ContextAccess,
  cursor: string | null,
  limit: number,
  working: boolean,
): EverywhereAnswer {
  TenantAuth.requireInside(access);
  const { sql, entity } = access.context;
  const rows = ReachSql.selectEverywhere(
    sql,
    everywhereKey(cursor),
    limit + 1,
    working,
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  // An organization's agent has the organization at the top of its path, and the person who made it only in its chain.
  const makers = page.map((r) => {
    const chain = AccessSetSql.selectLineage(sql, r.accountId)?.chain;
    const above = r.path === null ? undefined : idsOf(r.path).at(-2);
    return (
      chain?.[0] ??
      (above === undefined ||
      (above === entity.tenantId && entity.kind === "Organization")
        ? null
        : above)
    );
  });
  const ids = [...page.map((r) => r.accountId), ...makers].filter(
    (id) => id !== null,
  );
  const names = new Map(
    [ids.slice(0, EVERYWHERE_PAGE), ids.slice(EVERYWHERE_PAGE)]
      .flatMap((some) => DirectorySql.selectAccounts(sql, some))
      .map((a) => [a.accountId, a.login]),
  );
  return {
    agents: page.map((r, i) => {
      const maker = makers[i] ?? null;
      return {
        accountId: r.accountId,
        login: names.get(r.accountId) ?? null,
        role: AccessSetOps.roleAt(r.rank) ?? "read",
        maker:
          maker === null
            ? null
            : { accountId: maker, login: names.get(maker) ?? null },
        givenAt: r.givenAt,
      };
    }),
    total: ReachSql.countEverywhere(sql, working),
    next:
      rows.length > limit && last !== undefined
        ? [last.rank, last.accountId, last.login].join(".")
        : null,
  };
}

/** `GET /reach/agents/:accountId/all`: the agent's "all of" row here, or null. Anyone inside the Tenant. */
function agentAll(
  access: Tenant.ContextAccess,
  accountId: number,
): { readonly role: Role; readonly givenAt: number } | null {
  TenantAuth.requireInside(access);
  const row = AccessSetSql.selectAgentAll(access.context.sql, accountId);
  return row === undefined ? null : { role: row.role, givenAt: row.givenAt };
}

/** Logins one people page looks at, at most: a page is read within one window of the login order. */
const PEOPLE_WINDOW = 1_000;
/** Team sources one person's row names, at most (by slug). */
const PEOPLE_TEAMS = 20;

/** A people cursor: `<accountId>.<login lowered>` (a login has no dot, but read past the first). */
function loginKeyOf(cursor: string | null): ReachSql.LoginKey | null {
  if (cursor === null || cursor === "") return null;
  const dot = cursor.indexOf(".");
  const accountId = Number(cursor.slice(0, dot));
  if (dot < 1 || !Number.isSafeInteger(accountId))
    refuse(400, "contract", "Bad cursor");
  return { accountId, login: cursor.slice(dot + 1) };
}

const cursorOf = (k: ReachSql.LoginKey): string =>
  String(k.accountId) + "." + k.login;

const keyAfter = (a: ReachSql.LoginKey, b: ReachSql.LoginKey): boolean =>
  a.login > b.login || (a.login === b.login && a.accountId > b.accountId);

/** Who may read a repository's people, and what of them they see: people() and peopleByRole()'s start. */
interface PeopleReader {
  readonly sql: SqlStorage;
  readonly repoId: number;
  readonly orgOwned: boolean;
  readonly trimmed: boolean;
  readonly base: Role | null;
  /** Whose roles the page lists: trimmed, only direct grants and the owner. */
  readonly scope: Affiliation;
  readonly members: "all" | "owners" | "none";
  /** The owner and an owning agent's person, who administer it (an org isn't listed). */
  readonly owners: readonly ReachSql.LoginKey[];
  /** The reader administers it: they're told which agents are shut out. */
  readonly administers: boolean;
}

/**
 * Anyone who reads the repository may list its people, but not someone who reads it only because it's
 * public (403: they see its owner); a reader outside the owning org who can't write sees only direct
 * grants and the owner (`trimmed`), and may not list outside collaborators.
 */
function peopleReader(
  access: Tenant.ContextAccess,
  repoId: number,
  affiliation: Affiliation,
): PeopleReader {
  const context = access.context;
  const { sql } = context;
  requireRepo(context, repoId);
  const reader = TenantAuth.principalOf(access);
  // Ranked as can() ranks a repository's routes: the least over the reader and its chain, within
  // its token and grant.
  if (
    TenantAuth.rankWithin(access, reader, repoId, {
      public: true,
      direct: true,
    }) === 0
  )
    refuse(404, "not-found", "Not Found");
  const own = TenantAuth.rankWithin(access, reader, repoId, {
    public: false,
    direct: true,
  });
  if (own === 0)
    refuse(
      403,
      "forbidden",
      "Must have push access to view repository collaborators.",
    );
  const owner = ReachSql.repoOwner(sql, repoId);
  const orgOwned = owner?.kind === "Organization";
  // Untrimmed for the org's members, and for a writer whose token and grant can write contents
  // too (main's can(contents:write)).
  const writes =
    own >= ReachSql.rankOf("write") &&
    TenantAuth.refusalWithin(access, reader, repoId, "contents", "write") ===
      null;
  const trimmed = orgOwned && !TenantAuth.isInside(access, reader) && !writes;
  if (trimmed && affiliation === "outside")
    refuse(
      403,
      "forbidden",
      "Only the organization's members and the repository's writers can list its outside collaborators.",
    );
  const base = orgOwned ? ReachSql.selectBase(sql) : null;
  const scope = trimmed ? "direct" : affiliation;
  const owners: ReachSql.LoginKey[] =
    owner === undefined || orgOwned || scope === "outside"
      ? []
      : [
          {
            accountId: owner.ownerId,
            login: (owner.login ?? "").toLowerCase(),
          },
          ...(owner.personId === null
            ? []
            : [
                {
                  accountId: owner.personId,
                  login: (owner.personLogin ?? "").toLowerCase(),
                },
              ]),
        ];
  return {
    sql,
    repoId,
    orgOwned,
    trimmed,
    base,
    scope,
    members: !orgOwned ? "none" : base !== null ? "all" : "owners",
    owners,
    administers: !trimmed && own >= ReachSql.rankOf("admin"),
  };
}

/**
 * One account's row on the people page, before what the person an agent acts for takes away: every
 * source of its role, highest first; `shutOut` for an agent kept out of it (null when nobody's told);
 * null when it holds nothing here.
 */
function personHere(
  context: Tenant.Context,
  r: PeopleReader,
  accountId: number,
  isOwner: boolean,
): Person | { readonly shutOut: ShutOut | null } | null {
  if (isAgentId(accountId)) return agentHere(context, r, accountId, isOwner);
  const { sql, repoId, orgOwned, trimmed, base } = r;
  const sources: Source[] = [];
  if (isOwner) sources.push({ kind: "owner", role: "admin" });
  if (orgOwned && !trimmed) {
    const m = ReachSql.selectMember(sql, accountId);
    if (m?.role === "owner")
      sources.push({ kind: "org", owns: true, role: "admin" });
    else if (m !== undefined && base !== null)
      sources.push({ kind: "org", role: base });
    for (const t of ReachSql.teamSources(sql, repoId, accountId, PEOPLE_TEAMS))
      sources.push({ kind: "team", team: t.slug, role: t.role });
  }
  const grant = ReachSql.selectAccess(sql, repoId, accountId);
  if (grant !== undefined) sources.push({ kind: "direct", role: grant.role });
  // Highest first; the person's role is the first's.
  sources.sort((a, b) => ReachSql.rankOf(b.role) - ReachSql.rankOf(a.role));
  const top = sources[0];
  if (top === undefined) return null;
  return {
    accountId,
    role: top.role,
    sources,
    refs: grant === undefined ? null : ReachSql.patterns(grant.refs),
    paths: grant === undefined ? null : ReachSql.patterns(grant.paths),
    limitedBy: null,
  };
}

/** The person at the top of an agent's chain, where this Tenant knows its chain (actedForHere, where it doesn't). */
const topOf = (sql: SqlStorage, accountId: number): number | undefined =>
  AccessSetSql.selectLineage(sql, accountId)?.chain.find(
    (id) => !isAgentId(id),
  );

/** Whether an agent homed here has retired and not ended yet: its last session keeps its roles to save its work. */
function savingHere(sql: SqlStorage, accountId: number): boolean {
  if (DirectorySql.selectRetiredAt(sql, accountId) === null) return false;
  const standing = ReachSql.selectStanding(sql, accountId);
  return standing !== undefined && standing.state !== "ended";
}

/**
 * An agent's row (personHere): it holds what its own rows give, as withdrawal marks leave them
 * (docs/contributing/access.md), never a team's role, the base role or the agents' above it. An administrator is
 * told of one kept out of this repository though it has "all of" the owner's.
 */
function agentHere(
  context: Tenant.Context,
  r: PeopleReader,
  accountId: number,
  isOwner: boolean,
): ReturnType<typeof personHere> {
  const { sql, repoId, orgOwned, trimmed } = r;
  const role = ReachSql.roleAt(
    ReachSql.rankOn(sql, repoId, accountId, { public: false, direct: true }),
  );
  if (role === null) {
    const person = r.administers ? topOf(sql, accountId) : undefined;
    return ReachSql.isShutOut(sql, repoId, accountId) &&
      AccessSetSql.selectAgentAll(sql, accountId) !== undefined
      ? {
          shutOut: r.administers
            ? {
                accountId,
                maker:
                  AccessSetOps.makerOf(sql, repoId, accountId) ??
                  context.entity.tenantId,
                ...(person === undefined ? {} : { person }),
              }
            : null,
        }
      : null;
  }
  const sources: Source[] = [];
  if (isOwner) sources.push({ kind: "owner", role: "admin" });
  const row = ReachSql.selectAccess(sql, repoId, accountId);
  if (row !== undefined) sources.push({ kind: "direct", role: row.role });
  // A row of its own decides alone; "all of" gives its role where there's none.
  const all =
    row === undefined ? AccessSetSql.selectAgentAll(sql, accountId) : undefined;
  if (all !== undefined) sources.push({ kind: "all", role: all.role });
  // A team of its above that role gives it nothing: named apart, so its row can say so.
  const above = (
    orgOwned && !trimmed
      ? ReachSql.teamSources(sql, repoId, accountId, PEOPLE_TEAMS)
      : []
  )
    .filter((x) => ReachSql.rankOf(x.role) > ReachSql.rankOf(role))
    .sort((a, b) => ReachSql.rankOf(b.role) - ReachSql.rankOf(a.role))[0];
  const maker = trimmed
    ? undefined
    : AccessSetOps.makerOf(sql, repoId, accountId);
  const broughtBy = trimmed || row === undefined ? null : row.broughtBy;
  const saving = !trimmed && savingHere(sql, accountId);
  return {
    ...(saving ? { saving } : {}),
    ...(maker === undefined ? {} : { maker }),
    ...(!trimmed && ReachSql.selectMade(sql, repoId)?.agentId === accountId
      ? { madeIt: true }
      : {}),
    ...(broughtBy === null ? {} : { broughtBy }),
    ...(above === undefined
      ? {}
      : { teamAbove: { team: above.slug, role: above.role } }),
    accountId,
    role,
    sources,
    refs: row === undefined ? null : ReachSql.patterns(row.refs),
    paths: row === undefined ? null : ReachSql.patterns(row.paths),
    limitedBy: null,
  };
}

/** The rows of `keys`, each as personHere has it, and the agents an administrator is told are shut out. */
function peopleHere(
  context: Tenant.Context,
  r: PeopleReader,
  keys: readonly ReachSql.LoginKey[],
): { people: Person[]; shutOut: ShutOut[] } {
  const isOwner = new Set(r.owners.map((o) => o.accountId));
  const people: Person[] = [];
  const shutOut: ShutOut[] = [];
  for (const k of keys) {
    const p = personHere(context, r, k.accountId, isOwner.has(k.accountId));
    if (p === null) continue;
    if ("shutOut" in p) {
      if (p.shutOut !== null) shutOut.push(p.shutOut);
      continue;
    }
    people.push(p);
  }
  return { people, shutOut };
}

/** Where the reader's own role comes from, as its row on the whole list would say; undefined with no row. */
function ownSources(
  access: Tenant.ContextAccess,
  r: PeopleReader,
): readonly Source[] | undefined {
  const { id } = TenantAuth.principalOf(access);
  const isOwner = r.owners.some((o) => o.accountId === id);
  const own = personHere(access.context, r, id, isOwner);
  return own === null || "shutOut" in own ? undefined : own.sources;
}

/**
 * Each agent as it acts here: at most what the person it acts for holds, as GET /reach/role has it: the
 * one at its chain's root. Trimmed, the org's roles are hidden, and with them an owner's: no limits show, and
 * no `person`. Calls: at most one, to the directory, for the agents whose chain this Tenant doesn't keep.
 */
async function actingAsHere(
  context: Tenant.Context,
  r: PeopleReader,
  people: readonly Person[],
): Promise<Person[]> {
  if (r.trimmed) return [...people];
  const { sql, repoId } = r;
  const roots = new Map<number, number>();
  for (const { accountId } of people) {
    const root = topOf(sql, accountId);
    if (root !== undefined) roots.set(accountId, root);
  }
  const others = await actedForHere(
    context,
    people
      .map((p) => p.accountId)
      .filter((id) => isAgentId(id) && !roots.has(id)),
  );
  return people.map((p): Person => {
    const person = roots.get(p.accountId);
    const other = others.get(p.accountId);
    const by = person ?? other?.person;
    // An organization holds no role of its own on a repository, and caps nothing: GET /reach/role holds an
    // agent only by a person in its chain (ReachSql.judgedOn), and an organization's own agent may have none
    // (githost#694). Nor does its own organization, here.
    if (by === undefined)
      return other === undefined ? p : { ...p, person: other.ownerId };
    if (by === context.entity.tenantId) return { ...p, person: by };
    // Without what a public repository lets anyone read, which gives an agent no role (repo/can.ts, githost#825).
    const rank = ReachSql.rankOn(sql, repoId, by, {
      public: false,
      direct: true,
    });
    if (rank >= ReachSql.rankOf(p.role)) return { ...p, person: by };
    const role = ReachSql.roleAt(rank);
    return { ...p, person: by, role, limitedBy: { accountId: by, role } };
  });
}

/**
 * `GET /reach/people`: who holds a role on a repository, by login, as main's people page and
 * GitHub's collaborators list have it (peopleReader says who may ask, and what they see). Each person
 * carries every source of its role, a team by slug, and an agent what the person it acts for
 * takes away (`limitedBy`). An administrator is also told which agents with "all of" are kept out. The page reads one window of
 * PEOPLE_WINDOW logins, so it may be short, even empty, with `next` to follow. Calls: at most one,
 * the directory's, for whom the page's agents act where this Tenant doesn't keep their chain.
 */
async function people(
  access: Tenant.ContextAccess,
  q: PeopleQuery,
): Promise<PeopleAnswer> {
  const context = access.context;
  const r = peopleReader(access, q.repoId, q.affiliation);
  const after = loginKeyOf(q.after);
  const through = ReachSql.loginsWindowEnd(r.sql, after, PEOPLE_WINDOW);
  const skip = q.skip ?? 0;
  const found = ReachSql.peopleByLogin(
    r.sql,
    q.repoId,
    r.scope,
    r.members,
    after,
    through,
    skip + q.limit + 1,
  );
  const keys = new Map(found.map((k) => [k.accountId, k]));
  for (const o of r.owners)
    if (
      !keys.has(o.accountId) &&
      (after === null || keyAfter(o, after)) &&
      (through === null || !keyAfter(o, through))
    )
      keys.set(o.accountId, o);
  const ordered = [...keys.values()].sort((a, b) =>
    keyAfter(a, b) ? 1 : keyAfter(b, a) ? -1 : 0,
  );
  const page = ordered.slice(skip, skip + q.limit);
  // A page asked by its number counts through the first page's window, so the two agree.
  if (skip > 0 && page.length < q.limit && through !== null)
    throw pastCounting();
  const last = page.at(-1);
  const next =
    ordered.length > skip + q.limit && last !== undefined
      ? cursorOf(last)
      : through === null
        ? null
        : cursorOf(through);
  const { people: out, shutOut } = peopleHere(context, r, page);
  const people = await actingAsHere(context, r, out);
  const you = q.affiliation === "direct" ? ownSources(access, r) : undefined;
  return {
    people,
    shutOut,
    next,
    trimmed: r.trimmed,
    ...(you === undefined ? {} : { you }),
    ...(q.affiliation === "direct" && r.administers
      ? { beside: ReachSql.selectBeside(r.sql, q.repoId, Date.now()) }
      : {}),
  };
}

/** People one Members read looks at, at most, in its order: people, then agents, each by login. */
const ROLE_WINDOW = 500;
/** Rows each group shows before its Show more. */
const GROUP_FIRST = 20;
/** Members' groups, highest first, and those an agent capped to nothing falls in. */
const GROUP_ROLES: readonly (Role | null)[] = [
  "admin",
  "maintain",
  "write",
  "triage",
  "read",
  null,
];

/** A Members cursor: `<0|1>.<accountId>.<login lowered>`, people (0) before agents (1). */
function groupKeyOf(cursor: string | null): ReachSql.GroupKey | null {
  if (cursor === null || cursor === "") return null;
  const m = /^([01])\.(\d{1,16})\.(.*)$/s.exec(cursor);
  const id = m === null ? NaN : Number(m[2]);
  if (m === null || !Number.isSafeInteger(id))
    return refuse(400, "contract", "Bad cursor");
  return { agent: m[1] === "1" ? 1 : 0, accountId: id, login: m[3] ?? "" };
}

const groupCursorOf = (k: ReachSql.GroupKey): string =>
  String(k.agent) + "." + String(k.accountId) + "." + k.login;

const groupAfter = (a: ReachSql.GroupKey, b: ReachSql.GroupKey): boolean =>
  a.agent !== b.agent ? a.agent > b.agent : keyAfter(a, b);

/**
 * Whether one who can write here can write to `ref` ("there") or only to other branches ("elsewhere"); undefined for one who can write
 * nowhere here, a blocked one included. It asks what a push asks (role, above): the limits on refs of an agent's own grant and of
 * everyone's above it, each where nothing else gives them write (narrowing). Each account is looked at once.
 * Not seen: the limit of an agent above one from another account, whose chain this Tenant doesn't keep; its person's is.
 */
function writingTo(
  context: Tenant.Context,
  repoId: number,
  ref: string,
): (p: Person) => "there" | "elsewhere" | undefined {
  const { sql } = context;
  const held = new Map<number, "blocked" | "limited" | "free">();
  const heldAs = (id: number): "blocked" | "limited" | "free" => {
    const known = held.get(id);
    if (known !== undefined) return known;
    const grant = ReachSql.selectAccess(sql, repoId, id);
    const { refs } =
      grant === undefined
        ? { refs: null }
        : narrowing(sql, repoId, id, grant, undefined);
    const as = BlocksSql.anyBlocked(sql, [id])
      ? "blocked"
      : refs !== null && !matchesAny(ref, refs)
        ? "limited"
        : "free";
    held.set(id, as);
    return as;
  };
  return (p) => {
    if (ReachSql.rankOf(p.role) < ReachSql.rankOf("write")) return undefined;
    const as = [
      p.accountId,
      ...(AccessSetSql.selectLineage(sql, p.accountId)?.chain ?? []),
      ...(p.person === undefined ? [] : [p.person]),
    ].map(heldAs);
    return as.includes("blocked")
      ? undefined
      : as.includes("limited")
        ? "elsewhere"
        : "there";
  };
}

/**
 * `GET /reach/people/by-role`: a repository's people by role, highest first, and within a role
 * people before agents, each by login (Members). Without `role`, each group's first GROUP_FIRST and a
 * cursor for the rest; with it, that group alone, `limit` a page after `after`. Either way one window
 * of ROLE_WINDOW people in that order is read, so a group may come back short with `next` to follow,
 * and a role is each one's as it acts here (withLimits). People come first, so a repository's owners
 * are on the first page however many agents it has. A group's `total` is counted in the window from
 * the start, on its later pages too, so it's null past ROLE_WINDOW people rather than a read that
 * grows with them. With `find`, it's all of that for the logins it's in, and with `everywhere` for agents with a role on
 * every repository: how somebody finds one agent among hundreds to change (githost#902). With `ref`, how many can write
 * to it, and with `writesRef` those alone: who could have pushed to the default branch. Who may ask, and what they see: peopleReader.
 * Calls: at most one, as people().
 */
async function peopleByRole(
  access: Tenant.ContextAccess,
  q: PeopleByRoleQuery,
): Promise<PeopleByRoleAnswer> {
  const context = access.context;
  const r = peopleReader(access, q.repoId, "all");
  const find = q.find?.toLowerCase();
  const everywhere = q.everywhere === true;
  const after = groupKeyOf(q.after);
  const read = (from: ReachSql.GroupKey | null) =>
    ReachSql.peopleInOrder(
      r.sql,
      q.repoId,
      r.scope,
      r.members,
      from,
      { find, everywhere },
      ROLE_WINDOW + 1,
    );
  // From the start, so a group's later pages can count it too; from the cursor where one window
  // doesn't hold everyone. At most two reads of ROLE_WINDOW, however many there are.
  let from: ReachSql.GroupKey | null = null;
  let found = read(null);
  if (after !== null && found.length > ROLE_WINDOW) {
    from = after;
    found = read(after);
  }
  const cut = found.length > ROLE_WINDOW;
  const window = found.slice(0, ROLE_WINDOW);
  const keys = new Map<number, ReachSql.GroupKey>(
    window.map((k) => [k.accountId, k]),
  );
  // The owner and an owning agent's person, where they fall in the window (or past its end, uncut).
  const end = window.at(-1);
  for (const o of r.owners) {
    const k: ReachSql.GroupKey = {
      ...o,
      agent: isAgentId(o.accountId) ? 1 : 0,
    };
    if (
      !keys.has(o.accountId) &&
      !everywhere &&
      (find === undefined || o.login.includes(find)) &&
      (from === null || groupAfter(k, from)) &&
      (!cut || end === undefined || !groupAfter(k, end))
    )
      keys.set(o.accountId, k);
  }
  const ordered = [...keys.values()].sort((a, b) =>
    groupAfter(a, b) ? 1 : groupAfter(b, a) ? -1 : 0,
  );
  const { people: rows, shutOut } = peopleHere(context, r, ordered);
  const isEverywhere = (p: Person): boolean =>
    p.sources.some((x) => x.kind === "all");
  // One given a role here too is here by that one, which decides alone (ReachSql.agentRank).
  const everyone = await actingAsHere(context, r, rows);
  // Trimmed, a reader isn't shown what else gives somebody write, so nothing is said of who writes where.
  const writes =
    q.ref === undefined || r.trimmed
      ? undefined
      : writingTo(context, q.repoId, q.ref);
  const acting = everyone.filter(
    (p) =>
      (!everywhere || isEverywhere(p)) &&
      (q.writesRef !== true || writes === undefined || writes(p) === "there"),
  );
  const keyOf = new Map(ordered.map((k) => [k.accountId, k]));
  const windowEnd = cut && end !== undefined ? groupCursorOf(end) : null;
  const whole = from === null && !cut;
  const past = (p: Person): boolean => {
    const k = keyOf.get(p.accountId);
    return after === null || (k !== undefined && groupAfter(k, after));
  };
  const roles = q.role === undefined ? GROUP_ROLES : [q.role];
  const shown = q.role === undefined ? GROUP_FIRST : q.limit;
  const groups = roles.flatMap((role) => {
    const all = acting.filter((p) => p.role === role);
    const rest = all.filter(past);
    // The very login asked for is on the first page, however many others have it in theirs.
    const page = rest.filter(
      (p, i) =>
        i < shown || (after === null && keyOf.get(p.accountId)?.login === find),
    );
    const last = rest.slice(0, shown).at(-1);
    const lastKey = last === undefined ? undefined : keyOf.get(last.accountId);
    const next =
      rest.length > shown && lastKey !== undefined
        ? groupCursorOf(lastKey)
        : windowEnd;
    return page.length === 0 && next === null
      ? []
      : [{ role, people: page, next, total: whole ? all.length : null }];
  });
  const you = ownSources(access, r);
  const writing =
    writes === undefined || !whole || find !== undefined || everywhere
      ? undefined
      : everyone.map(writes);
  return {
    groups,
    everywhere: whole ? acting.filter(isEverywhere).length : null,
    writers:
      writing === undefined
        ? undefined
        : {
            ref: writing.filter((w) => w === "there").length,
            elsewhere: writing.filter((w) => w === "elsewhere").length,
          },
    shutOut,
    trimmed: r.trimmed,
    ...(you === undefined ? {} : { you }),
  };
}

/**
 * The owners of `agents` by id: from this Tenant's account rows where it holds them, and the rest
 * from the directory in one read (none when every one is held).
 */
async function ownersOf(
  context: Tenant.Context,
  agents: readonly number[],
): Promise<Map<number, number>> {
  const owners = new Map<number, number>();
  const asked: number[] = [];
  for (const id of agents) {
    const held =
      DirectorySql.selectAccount(context.sql, id)?.ownerId ??
      ReachSql.selectAgentHome(context.sql, id);
    if (held !== null) owners.set(id, held);
    else asked.push(id);
  }
  if (asked.length === 0) return owners;
  const found = await ownersOfAgents(context.directory, asked);
  for (const [id, owner] of found) owners.set(id, owner);
  return owners;
}

/** Whom an agent acts for here: the person whose role holds it, none for an organization's own that no person started. */
type ActedFor = {
  readonly ownerId: number;
  readonly person?: number;
  /** Neither this Tenant nor the directory says what its owner is: `person` is that owner, who may be an organization. */
  readonly guessed?: true;
};

/**
 * Whom agents act for whose chain this Tenant doesn't keep, since they came by an invitation or an administrator's
 * grant: a person's agent for its owner, where this Tenant holds that person; for the rest, as one directory read
 * has it. An organization's agent acts for the member who started its chain, whom nothing here names (githost#698).
 */
async function actedForHere(
  context: Tenant.Context,
  agents: readonly number[],
  { out, held, asked } = actedAsHeld(context, agents),
): Promise<Map<number, ActedFor>> {
  if (asked.length === 0) return out;
  const found = await actsFor(context.directory, asked);
  for (const id of asked) {
    const f = found.get(id);
    const person = f?.ownerType === "User" ? f.ownerId : f?.person;
    const acted =
      f === undefined
        ? held.get(id)
        : { ownerId: f.ownerId, ...(person === undefined ? {} : { person }) };
    if (acted !== undefined) out.set(id, acted);
  }
  return out;
}

/** actedForHere's, as this Tenant alone has them: those settled (`out`), and those `asked` of the directory. */
function actedAsHeld(
  context: Tenant.Context,
  agents: readonly number[],
): {
  readonly out: Map<number, ActedFor>;
  readonly held: ReadonlyMap<number, ActedFor>;
  readonly asked: readonly number[];
} {
  const { sql } = context;
  const out = new Map<number, ActedFor>();
  const asked: number[] = [];
  // Its owner as this Tenant holds it: its account's, else its home's, which is its owner's account.
  const held = new Map<number, ActedFor>();
  for (const id of agents) {
    const ownerId =
      DirectorySql.selectAccount(sql, id)?.ownerId ??
      ReachSql.selectAgentHome(sql, id);
    const kind =
      ownerId === null
        ? undefined
        : ownerId === context.entity.tenantId
          ? context.entity.kind
          : DirectorySql.selectAccount(sql, ownerId)?.kind;
    if (ownerId !== null && kind !== undefined && kind !== "Organization")
      out.set(id, { ownerId, person: ownerId });
    else {
      // One the directory doesn't answer for (made a moment ago, not copied there yet) is capped by the owner
      // this Tenant holds, unless it's known to be an organization (githost#694): a list that shows a cap
      // where there's none says too little, never too much.
      if (ownerId !== null)
        held.set(
          id,
          kind === undefined
            ? { ownerId, person: ownerId, guessed: true }
            : { ownerId },
        );
      asked.push(id);
    }
  }
  return { out, held, asked };
}

/**
 * The person each of `agents` acts for here, whose role holds it. Left out: one no person started, and one whose
 * person is only guessed, since holding it to an organization would say it has no role. At most one call.
 */
async function personsOf(
  context: Tenant.Context,
  agents: readonly number[],
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (const id of agents) {
    const person = topOf(context.sql, id);
    if (person !== undefined) out.set(id, person);
  }
  const others = await actedForHere(
    context,
    agents.filter((id) => !out.has(id)),
  );
  for (const [id, { person, guessed }] of others)
    if (person !== undefined && guessed === undefined) out.set(id, person);
  return out;
}

/** Repositories one Users row names above its standing, at most. */
const USERS_REPOS = 5;
/** Logins a Users page reads at a time within its window (and accounts it names in one read). */
const USERS_STEP = 100;

/**
 * `GET /reach/users`: the Users list, everyone the Tenant's logins hold, by login: its person and
 * agents, an org's members (a team's included), and everyone with a direct grant here. Each row
 * says where they stand (`all`) and up to USERS_REPOS repositories where a grant gives more.
 *
 * For whoever is inside: the Tenant's person and its agents; an org's members, its agents and its
 * members' agents (anyone else 404). An owner sees every row whole. Anyone else sees only the repositories they
 * can see themselves (with their chain), and someone whose every such repository they can't see
 * doesn't appear. One window of PEOPLE_WINDOW logins a page, so a page may be short, even empty,
 * with `next` to follow; each row reads two index ranges of at most USERS_REPOS + 1. No calls.
 */
function users(access: Tenant.ContextAccess, q: UsersQuery): UsersAnswer {
  const context = access.context;
  const { sql } = context;
  const tenant = context.entity;
  const viewer = TenantAuth.principalOf(access);
  // A member with a role, or an agent the org owns (main's principals()): never a member's own
  // agent, which isn't the org's.
  const inside =
    TenantAuth.isInside(access, viewer) ||
    (tenant.kind === "Organization" &&
      viewer.kind === "agent" &&
      viewer.owner === tenant.tenantId);
  if (!inside) refuse(404, "not-found", "No such account here");
  // The repositories listed are only those the viewer's token reaches.
  const within = TenantAuth.reposWithin(viewer);
  const seen = TenantAuth.isOwner(access, viewer)
    ? null
    : ReachSql.lowestRank([viewer.id, ...viewer.chain], {
        public: true,
        direct: true,
      });
  const after = loginKeyOf(q.after);
  const through = ReachSql.loginsWindowEnd(sql, after, PEOPLE_WINDOW);
  const base = tenant.kind === "Organization" ? ReachSql.selectBase(sql) : null;
  const users: User[] = [];
  // The last login looked at, kept or not: where the next page starts once this one is full.
  let looked = after;
  for (;;) {
    const keys = ReachSql.loginsBetween(sql, looked, through, USERS_STEP);
    const accounts = new Map(
      ReachSql.accountsOf(
        sql,
        keys.map((k) => k.accountId),
      ).map((a) => [a.accountId, a]),
    );
    for (const key of keys) {
      if (users.length === q.limit && looked !== null)
        return { users, next: cursorOf(looked) };
      looked = key;
      const account = accounts.get(key.accountId);
      const member = ReachSql.selectMember(sql, key.accountId);
      const standing: Standing | null =
        tenant.kind === "User" && key.accountId === tenant.tenantId
          ? "person"
          : account?.kind === "Bot" && account.ownerId === tenant.tenantId
            ? "agent"
            : (member?.role ?? null);
      // An agent has what it was given, whoever owns it: its "all of" row's role, and its own rows.
      const isAgent = isAgentId(key.accountId);
      const all: Role | null = isAgent
        ? ReachSql.roleAt(ReachSql.heldAll(sql, key.accountId))
        : standing === null
          ? null
          : standing === "member"
            ? base
            : "admin";
      const above = all === null ? 0 : ReachSql.rankOf(all);
      const found =
        all === "admin"
          ? []
          : mergeGrants(
              ReachSql.directAbove(
                sql,
                key.accountId,
                above,
                seen,
                USERS_REPOS + 1,
              ),
              isAgent
                ? []
                : ReachSql.teamAbove(
                    sql,
                    key.accountId,
                    above,
                    seen,
                    USERS_REPOS + 1,
                  ),
            );
      const reached =
        within === null
          ? found
          : found.filter((g) => within.includes(g.repoId));
      if (standing === null && all === null && reached.length === 0) continue;
      users.push({
        accountId: key.accountId,
        standing,
        all,
        repos: reached.slice(0, USERS_REPOS).flatMap((g) => {
          const role = ReachSql.roleAt(g.rank);
          return role === null ? [] : [{ repoId: g.repoId, role }];
        }),
        more: reached.length > USERS_REPOS,
      });
    }
    if (keys.length < USERS_STEP) break;
  }
  return { users, next: through === null ? null : cursorOf(through) };
}

/** Two sources' grants as one, each repository at its higher rank, highest first then by id. */
function mergeGrants(
  a: readonly ReachSql.RankedGrant[],
  b: readonly ReachSql.RankedGrant[],
): ReachSql.RankedGrant[] {
  const best = new Map<number, number>();
  for (const g of [...a, ...b])
    best.set(g.repoId, Math.max(best.get(g.repoId) ?? 0, g.rank));
  return [...best]
    .map(([repoId, rank]) => ({ repoId, rank }))
    .toSorted((x, y) =>
      y.rank !== x.rank ? y.rank - x.rank : x.repoId - y.repoId,
    );
}

/** Most assignable ids one read answers. With MAX_ASKED_READERS, as many as the directory's assignable() names at once. */
const MAX_ASSIGNABLE_IDS = 500;
/** Whom one held run tells at most: an event's tells are capped at as many (notify-record TELL_MAX). */
const MAX_APPROVERS = 20;
/** People who can't be assigned, and can be asked to review, one read answers at most: a menu's first page. */
const MAX_ASKED_READERS = 100;
/** Teams one read offers for a review at most. */
const MAX_ASKED_TEAMS = 100;
/** Candidates one read ranks at most, kept or not: an org's members who can't be assigned still cost. */
const MAX_ASSIGNABLE_SCANNED = 2_000;

/**
 * `GET /reach/approvers`: the people who administer a repository, whom a run held for approval tells.
 * Admins and not every writer, who may approve it too: a notice is for whoever answers for the
 * repository, and a fork's pushes would otherwise ring everyone who writes here.
 */
function approvers(
  context: Tenant.Context,
  repoId: number,
  except: number | null,
  /** A deleted repository's owner, as it says itself: it isn't listed here. */
  deletedOwner?: number,
): ApproversAnswer {
  const owner =
    deletedOwner ?? DirectorySql.selectRepo(context.sql, repoId)?.ownerId;
  if (owner === undefined) return refuse(404, "not-found", "Not Found");
  if (context.entity.deletion !== undefined) return { ids: [] };
  return {
    ids: ReachSql.administrators(
      context.sql,
      repoId,
      owner,
      except,
      AGENT_IDS,
      MAX_APPROVERS,
    ),
  };
}

/** Whether every member of the org can open a repository, whatever teams they're in. */
function membersOpen({ sql }: Tenant.Context, repoId: number): boolean {
  return (
    ReachSql.selectBase(sql) !== null ||
    DirectorySql.selectRepo(sql, repoId)?.visibility === "public"
  );
}

/** Of ≤ MAX_OPENS teams, the org's that can open a repository, for a caller who can (404 for anyone else). */
function teamsThatOpen(
  access: Tenant.ContextAccess,
  asked: TeamsAsked,
  repoId: number,
): TeamsWhichAnswer {
  const { context } = access;
  requireRepo(context, repoId);
  const reader = TenantAuth.principalOf(access);
  if (
    TenantAuth.rankWithin(access, reader, repoId, {
      public: true,
      direct: true,
    }) === 0
  )
    refuse(404, "not-found", "Not Found");
  if (("slugs" in asked ? asked.slugs : asked.ids).length > MAX_OPENS)
    refuse(
      422,
      "too-many-slugs",
      "At most " + String(MAX_OPENS) + " team slugs or ids for a repository",
    );
  const { teams } = teamsWhich(context, asked);
  return {
    teams: membersOpen(context, repoId)
      ? teams
      : teams.filter(
          (t) =>
            ReachSql.selectTeamGrant(context.sql, repoId, t.teamId) !==
            undefined,
        ),
  };
}

/** The org's teams whose members can open a repository: all of them where every member can, else those given a role on it. */
function teamsHere(context: Tenant.Context, repoId: number): AskableTeam[] {
  const { sql } = context;
  const teams = membersOpen(context, repoId)
    ? ReachSql.listTeams(sql, 0, MAX_ASKED_TEAMS)
    : ReachSql.repoTeams(sql, repoId, 0, MAX_ASKED_TEAMS);
  return teams.map((t) => ({ teamId: t.teamId, slug: t.slug, name: t.name }));
}

/**
 * `GET /reach/assignable`: who an issue or pull request here may be assigned to, as GitHub has it:
 * anyone the rule ranks write or above, and the org's members who can read it. Ids only, by id:
 * the directory names them (one query), so no login is copied here. `more` when the scan stopped
 * at MAX_ASSIGNABLE_IDS kept or MAX_ASSIGNABLE_SCANNED ranked, with candidates left. The reader must
 * see the repository (404), and gets the list only from inside the Tenant (its members see one
 * another) or where it may assign (triage or above): to anyone else it's empty, since it names the
 * org's members, and membership isn't public here.
 *
 * With `reviews`, there's also `readers`: whoever else has a role here, who can't be assigned but can be asked to
 * review, at most MAX_ASKED_READERS, with `more` when there are others. They're outside collaborators, so they're
 * for whoever People (peopleReader) shows those to: a reader at triage or above, or inside the org with a role
 * here. And a reader inside the org gets `teams`: those that can open the repository, at most MAX_ASKED_TEAMS.
 */
function assignable(
  access: Tenant.ContextAccess,
  repoId: number,
  reviews: boolean,
): AssignableAnswer {
  const context = access.context;
  requireRepo(context, repoId);
  const reader = TenantAuth.principalOf(access);
  const readerRank = TenantAuth.rankWithin(access, reader, repoId, {
    public: true,
    direct: true,
  });
  if (readerRank === 0) refuse(404, "not-found", "Not Found");
  if (
    readerRank < ReachSql.rankOf("triage") &&
    !TenantAuth.isInside(access, reader)
  )
    return { ids: [], readers: [], teams: [], more: false };
  const ids: number[] = [];
  const readers: number[] = [];
  const inside = TenantAuth.isInside(access, reader);
  const listsReaders =
    reviews &&
    (readerRank >= ReachSql.rankOf("triage") ||
      (inside &&
        TenantAuth.rankWithin(access, reader, repoId, {
          public: false,
          direct: true,
        }) > 0));
  const teams = reviews && inside ? teamsHere(context, repoId) : [];
  const write = ReachSql.rankOf("write");
  let cursor = 0;
  // Somebody who can only be asked to review was found past the most of them listed.
  let pastReaders = false;
  // Stopped at a bound: more only when a candidate is left past the last one ranked.
  const stopped = (): AssignableAnswer => ({
    ids,
    readers,
    teams,
    more:
      pastReaders ||
      ReachSql.candidates(context.sql, repoId, cursor, 1).length > 0,
  });
  for (let scanned = 0; ; scanned += 100) {
    if (scanned >= MAX_ASSIGNABLE_SCANNED) return stopped();
    const page = ReachSql.candidates(context.sql, repoId, cursor, 100);
    // A retired agent takes no work (roles), so it takes no place among the ids kept either: a
    // team that has retired hundreds would otherwise be offered few of those at work.
    const retired = DirectorySql.selectRetired(context.sql, page);
    for (const id of page) {
      cursor = id;
      if (retired.has(id)) continue;
      const rank = MadeOps.rankOn(context, repoId, id, {
        public: false,
        direct: true,
      });
      // An organization is never assigned work, even its own repository's.
      if (DirectorySql.selectAccount(context.sql, id)?.kind === "Organization")
        continue;
      const member = ReachSql.selectMember(context.sql, id) !== undefined;
      if (rank >= write || (member && rank > 0)) ids.push(id);
      else if (listsReaders && rank > 0) {
        if (readers.length < MAX_ASKED_READERS) readers.push(id);
        else pastReaders = true;
      }
      if (ids.length === MAX_ASSIGNABLE_IDS) return stopped();
    }
    if (page.length < 100) return { ids, readers, teams, more: pastReaders };
  }
}

/**
 * Whether `accountId` may create (or fork) a repository owned by this Tenant's account: the account itself, or an
 * org's owner. GitHub's members_can_create_repositories reads false: a member or the org's agent asks an owner. A
 * person's agent creates under its own account, never another's.
 */
function mayCreate(context: Tenant.Context, accountId: number): boolean {
  if (accountId === context.entity.tenantId) return true;
  if (context.entity.kind !== "Organization") return false;
  return ReachSql.selectMember(context.sql, accountId)?.role === "owner";
}

/** How many repositories one tree of agents may have of its own at once here, and make in a day (githost#883). */
const MAX_OWN = 20;
const MAX_MADE_A_DAY = 20;
const DAY_MS = 24 * 3600_000;
/** How many that never said they were made one create clears: each adds one at most, so none are left behind. */
const UNMADE_DROPPED = 10;
/** Of those an agent may delete, how many a refusal names. */
const OWN_NAMED = 5;

/** The row for `repoId`, made by `makers` (the agent, then its chain). */
const madeRepo = (
  context: Tenant.Context,
  makers: readonly number[],
  repoId: number,
  at: number,
): ReachSql.MadeRepo => ({
  repoId,
  agentId: makers[0] ?? 0,
  rootId: rootOf(makers),
  at,
  own: context.entity.kind === "User",
});

/**
 * An agent's place for `repoId`, held in the reserve's transaction, so several made at once are all counted.
 * In a person's account it's refused past what its tree may have (githost#883): so many still its own at once,
 * deleted ones aside, and so many a day, those included.
 */
function placeMade(
  context: Tenant.Context,
  agent: Usage.MakingAgent,
  repoId: number,
  now: number,
): void {
  const { sql } = context;
  const m = madeRepo(context, [agent.id, ...agent.chain], repoId, now);
  // One whose place ran out before it said it was made never was.
  ReachSql.dropUnmade(sql, now - UsageOps.RESERVATION_TTL_MS, UNMADE_DROPPED);
  if (m.own && m.rootId !== null) {
    const { own, nthAt } = ReachSql.countMade(
      sql,
      m.rootId,
      now - DAY_MS,
      MAX_MADE_A_DAY,
    );
    const owner = loginOf(context, context.entity.tenantId);
    const tree =
      m.rootId === agent.id
        ? "This agent and those below it"
        : (heldLogin(context, m.rootId) ?? "The first agent above this one") +
          " and the agents below it";
    if (own >= MAX_OWN) {
      const names = ReachSql.namesOfOwn(sql, m.rootId, agent.id, OWN_NAMED);
      refuse(
        422,
        "too_many_repositories",
        tree +
          " have made " +
          String(own) +
          " repositories that are still their own, as many as they may have at once. " +
          (names.length > 0
            ? "This agent can delete those it made, such as " +
              names.map((n) => owner + "/" + n).join(", ")
            : "This agent made none of them: whichever made one can delete it, and so can " +
              owner),
      );
    }
    if (nthAt !== null)
      refuse(
        422,
        "too_many_repositories",
        tree +
          " have made " +
          String(MAX_MADE_A_DAY) +
          " repositories in the last day, as many as they may, deleted ones included. The next can be made in " +
          hoursWords(nthAt + DAY_MS - now),
      );
  }
  ReachSql.putMadeRepo(sql, m, true);
}

/** "about 3 hours", for a wait of under a day. */
const hoursWords = (ms: number): string => {
  const hours = Math.max(1, Math.ceil(ms / 3600_000));
  return hours === 1 ? "about an hour" : "about " + String(hours) + " hours";
};

/** Who made `repoId`: the owner's agent, or null. */
const madeBy = (context: Tenant.Context, repoId: number): MadeAnswer => ({
  made: ReachSql.selectMade(context.sql, repoId) ?? null,
});

/**
 * Refuse the owner's agent a repository unless it has "all of" the owner's at write or more (githost#734), or
 * makes a private one in its person's account, at a name no old address has (githost#883); each of its chain may
 * create here; and each agent of its chain is homed here, since one homed elsewhere couldn't be told of it. Its seal is judged as every later request's
 * is, so a create never succeeds where the read after it is refused. A refusal names who to ask.
 */
function requireMayMake(
  context: Tenant.Context,
  agent: Usage.MakingAgent,
): void {
  const { version } = TenantAuth.heldStanding(context, agent.id);
  if (agent.grantVersion === null || agent.grantVersion < version)
    throw new HttpError({
      status: 401,
      type: "grant-stale",
      message:
        "what this agent may do has changed: fetch a fresh seal and retry once",
    });
  // An agent does at most what each of its chain may: an organization's agent whose creator is no
  // longer an owner creates no more, as its creator can't. Agents in it make what it makes (made).
  // A refusal names only accounts this Tenant holds, by login, and says the others in words: never
  // an account by its id, which a reader here may not know.
  const here = (): string => loginOf(context, context.entity.tenantId);
  const barred = agent.chain.find(
    (id) => !isAgentId(id) && !mayCreate(context, id),
  );
  if (barred !== undefined) {
    const who = heldLogin(context, barred);
    refuse(
      403,
      "forbidden",
      (who === undefined
        ? "This agent can do only what each account that started it can, and one of them can't"
        : "This agent can do only what " + who + " can, and they can't") +
        " create repositories under " +
        here() +
        ": ask an owner of " +
        here() +
        " to make it",
    );
  }
  const away = agent.chain.find(
    (id) =>
      isAgentId(id) &&
      DirectorySql.selectAccount(context.sql, id)?.ownerId !==
        context.entity.tenantId,
  );
  if (away !== undefined) {
    const who = heldLogin(context, away);
    refuse(
      403,
      "forbidden",
      "This agent was started under " +
        (who === undefined ? "an agent" : who + ", an agent") +
        " of another account, which couldn't reach a repository it made here: ask " +
        here() +
        " to make it, or to start an agent of its own to",
    );
  }
  if (ReachSql.heldAll(context.sql, agent.id) < ReachSql.rankOf("write")) {
    const owner = here();
    if (context.entity.kind === "User") {
      if (agent.makes === "private" && !agent.moved) return;
      refuse(
        403,
        "forbidden",
        agent.makes === "private"
          ? "A repository that was renamed or moved had this name, and its old address still leads to it: choose another name, or ask " +
              owner +
              " to make this one"
          : agent.makes === "fork"
            ? "This agent can't fork into " +
              owner +
              "'s account, since it doesn't work in all of " +
              owner +
              "'s repositories: make a private repository and push the commits there, or ask " +
              owner +
              " to fork it"
            : "This agent makes only private repositories for " +
              owner +
              ", since it doesn't work in all of " +
              owner +
              "'s repositories: make it private, or ask " +
              owner +
              " to make it",
      );
    }
    refuse(
      403,
      "forbidden",
      "An agent makes repositories for " +
        owner +
        " once it works in all of its repositories, at write or more, and this one doesn't. " +
        "An owner of " +
        owner +
        " can give it that",
    );
  }
}

// ---- invitations ----

function toInvitation(r: ReachSql.InvitationRow): Invitation {
  return {
    inviteId: r.inviteId,
    kind: r.kind,
    repoId: r.repoId,
    inviteeId: r.inviteeId,
    role: r.role,
    invitedBy: r.invitedBy,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    refs: ReachSql.patterns(r.refs),
    paths: ReachSql.patterns(r.paths),
  };
}

/** An organization invitation for someone already a member. */
const ALREADY_A_MEMBER =
  "They're a member already: an owner changes their role from the organization's people";

/**
 * `POST /reach/invitations`: an org owner invites to the org, a repository admin to a repository.
 * Another owner's agent this Tenant knows nothing of has its home read first (agentHomeToLearn,
 * one directory read), so `invited` reaches the agent's home and its person sees it there.
 */
async function invite(
  access: Tenant.ContextAccess,
  ask: InvitationAsk,
  now: number,
): Promise<Invitation> {
  const context = access.context;
  const inviter = (): Principal =>
    ask.kind === "org"
      ? (requireOrg(context), TenantAuth.requireOwner(access, "write"))
      : (requireRepo(context, ask.repoId ?? 0),
        TenantAuth.requireRepoAdmin(access, ask.repoId ?? 0));
  inviter();
  // Only a person's seal accepts an org invitation: an agent's could never be accepted.
  if (ask.kind === "org" && isAgentId(ask.inviteeId))
    refuse(
      422,
      "not-a-user",
      "An agent isn't invited to an organization: an owner adds it as a member",
    );
  const home = await agentHomeToLearn(context, ask.inviteeId);
  const made = AuditActs.byCaller(access, now, () => {
    // After the await: the inviter's standing is read again, with the write.
    const p = inviter();
    // An invitation only ever adds a member: a role changes by PUT /reach/members, which keeps an
    // owner who can act and tells auth when an owner becomes a member.
    if (
      ask.kind === "org" &&
      ReachSql.selectMember(context.sql, ask.inviteeId) !== undefined
    )
      refuse(422, "already-a-member", ALREADY_A_MEMBER);
    refuseBlocked(context, ask.inviteeId, home);
    if (home !== null) ReachSql.putAgentHome(context.sql, ask.inviteeId, home);
    underDailyLimit(context.sql, ask.repoId ?? 0, now);
    const i: InvitationCreate = withLimits(
      ask,
      ask.repoId === null
        ? { refs: null, paths: null }
        : ReachSql.limitsInForce(context.sql, ask.repoId, ask.inviteeId, now),
    );
    const replaced =
      ask.repoId === null
        ? ReachSql.removeOrgInvitationOf(context.sql, ask.inviteeId)
        : ReachSql.removeRepoInvitationOf(
            context.sql,
            ask.repoId,
            ask.inviteeId,
          );
    const made = toInvitation(
      written(
        ReachSql.putInvitation(
          context.sql,
          i,
          p.id,
          AccessSetSql.timeAfterMarks(context.sql, now),
          now + INVITATION_MS,
          MAX_INVITATIONS,
        ),
      ),
    );
    ViewsOps.invited(context, made, now);
    ReachInvitedOps.queue(context, made, replaced);
    return made;
  });
  // The invitee's list has it on their next read.
  await ViewsOps.deliverNow(context, made.inviteeId);
  return made;
}

/** New invitations one repository, or the org, makes in a day at most (main's INVITATIONS_PER_DAY). */
const INVITATIONS_PER_DAY = 50;

/**
 * 422 `invitation-limit` once `scope` (a repository's id, or 0 for the org) has made
 * INVITATIONS_PER_DAY invitations in the last day; else it's noted as making one more. Inside the
 * invitation's transaction.
 */
function underDailyLimit(sql: SqlStorage, scope: number, now: number): void {
  if (
    ReachSql.invitationsMadeToday(sql, scope, now, INVITATIONS_PER_DAY) >=
    INVITATIONS_PER_DAY
  )
    refuse(
      422,
      "invitation-limit",
      "At most " +
        String(INVITATIONS_PER_DAY) +
        " invitations a day from here; try again tomorrow",
    );
  ReachSql.noteInvitationMade(sql, scope, now);
}

/** An invitation as written, or 422 when the Tenant holds MAX_INVITATIONS already. */
function written(
  row: ReachSql.InvitationRow | undefined,
): ReachSql.InvitationRow {
  return (
    row ??
    refuse(
      422,
      "too-many-invitations",
      "At most " +
        String(MAX_INVITATIONS) +
        " invitations can wait here at once; some must be answered or withdrawn first",
    )
  );
}

/**
 * `GET /reach/invitations`: an owner sees all; a repository admin, theirs; an invitee, its own; a
 * person, their agents'; an owner of an org, the org's agents'. The first INVITATIONS_LISTED by id,
 * `more` when others follow, each marked `answerable` when the viewer accepts or declines it. The
 * rows are read whole first (at most MAX_INVITATIONS, all a Tenant holds), so what a viewer may see
 * is never cut by what it may not. Invited agents' owners come from the directory (1); each other
 * org owning one is asked once (1 each, MAX_OWNING_ORGS_ASKED at most; one that doesn't answer
 * reads as not owned, and `omitted`).
 */
async function invitations(
  access: Tenant.ContextAccess,
  q: InvitationsQuery,
  now: number,
): Promise<InvitationsAnswer> {
  const p = TenantAuth.principalOf(access);
  const sql = access.context.sql;
  // An owner sees every invitation only on a token and grant for every repository (as an org-wide
  // change asks); otherwise as an admin of each repository its token and grant reach.
  const owner =
    TenantAuth.isOwner(access, p) &&
    TenantAuth.refusalWithin(access, p, null, "administration", "write") ===
      null;
  const rows = ReachSql.liveInvitations(
    sql,
    q.repoId ?? null,
    q.kind ?? null,
    now,
  ).slice(0, MAX_INVITATIONS);
  const agents = [
    ...new Set(
      rows.map((r) => r.inviteeId).filter((id) => isAgentId(id) && id !== p.id),
    ),
  ];
  const asked = agents.slice(0, MAX_LOOKUP);
  const answered = await agentsAnswered(access, p, asked);
  const answers = (inviteeId: number): boolean =>
    inviteeId === p.id || answered.agents.has(inviteeId);
  // A repository admin sees the repository's.
  const admin = new Map<number, boolean>();
  const adminOf = (repoId: number): boolean => {
    let is = admin.get(repoId);
    if (is === undefined) {
      // main's can(members:admin): admin, on a token and grant with administration:write.
      is =
        TenantAuth.rankWithin(access, p, repoId, {
          public: false,
          direct: true,
        }) >= ReachSql.rankOf("admin") &&
        TenantAuth.refusalWithin(
          access,
          p,
          repoId,
          "administration",
          "write",
        ) === null;
      admin.set(repoId, is);
    }
    return is;
  };
  const sees = (r: ReachSql.InvitationRow): boolean => {
    if (owner || answers(r.inviteeId)) return true;
    if (r.repoId === null) return false;
    return adminOf(r.repoId);
  };
  const administers = owner || (q.repoId !== undefined && adminOf(q.repoId));
  const out: InvitationListed[] = [];
  const omitted = answered.omitted || asked.length < agents.length;
  // The org's own list (to join it) is its people's: to anyone outside with none of their own, 404.
  const outside =
    q.kind === "org" &&
    q.repoId === undefined &&
    !TenantAuth.isInside(access, p);
  for (const r of rows) {
    if (!sees(r)) continue;
    if (out.length === INVITATIONS_LISTED)
      return {
        invitations: await withPersonRoles(access, q, administers, out),
        more: true,
        omitted,
        administers,
      };
    out.push({ ...toInvitation(r), answerable: answers(r.inviteeId) });
  }
  if (outside && out.length === 0) refuse(404, "not-found", "Not Found");
  // One repository's list is that repository's: to whoever can't read it and wasn't invited to it,
  // it isn't there, as a name that isn't (an empty list would say it exists).
  if (
    q.repoId !== undefined &&
    out.length === 0 &&
    !owner &&
    TenantAuth.rankWithin(access, p, q.repoId, {
      public: true,
      direct: true,
    }) === 0
  )
    refuse(404, "not-found", "Not Found");
  return {
    invitations: await withPersonRoles(access, q, administers, out),
    more: false,
    omitted,
    administers,
  };
}

/**
 * One repository's invitations with each invited agent's `personRole`, for whoever administers it: they can see and
 * change that person's role, and anyone else is told nothing of it. Any other list as it is. At most one call.
 */
async function withPersonRoles(
  access: Tenant.ContextAccess,
  { repoId }: InvitationsQuery,
  administers: boolean,
  listed: readonly InvitationListed[],
): Promise<readonly InvitationListed[]> {
  const agents = listed.map((i) => i.inviteeId).filter(isAgentId);
  if (repoId === undefined || !administers || agents.length === 0)
    return listed;
  const persons = await personsOf(access.context, agents);
  return listed.map((i) => {
    const person = persons.get(i.inviteeId);
    return person === undefined
      ? i
      : {
          ...i,
          personRole: ReachSql.roleAt(
            ReachSql.rankOn(access.context.sql, repoId, person, {
              public: false,
              direct: true,
            }),
          ),
        };
  });
}

/** `DELETE /reach/invitations/:inviteId`: revoke (who could invite), or decline (the invitee, or whoever answers for an invited agent). */
async function removeInvitation(
  access: Tenant.ContextAccess,
  inviteId: number,
): Promise<void> {
  const context = access.context;
  const row = ReachSql.selectInvitation(context.sql, inviteId);
  if (row === undefined) return;
  const removed = TenantAuth.removedId(access);
  if (removed === undefined) {
    const p = TenantAuth.principalOf(access);
    if (p.id === row.inviteeId || (await answersFor(access, p, row.inviteeId)))
      TenantAuth.requireOwnCredential(p);
    else if (row.kind === "org") TenantAuth.requireOwner(access, "write");
    else TenantAuth.requireRepoAdmin(access, row.repoId ?? 0);
  }
  // auth removes an account, and withdraws that account's own invitations alone.
  else if (removed !== row.inviteeId) return;
  const now = Date.now();
  const end = (): void => {
    ReachSql.removeInvitation(context.sql, inviteId);
    ViewsOps.uninvited(context, row.inviteeId, row, now);
  };
  // An account's removal is nobody's answer to its invitations: they didn't decline them.
  if (removed === undefined) AuditActs.byCaller(access, now, end);
  else AuditActs.following(context, now, "account-removed", end);
  // Gone from the invitee's list on their next read.
  await ViewsOps.deliverNow(context, row.inviteeId);
}

/** An invited agent's owner, and whether that owner is an organization. */
type AgentOwner = { readonly ownerId: number; readonly org: boolean };

/**
 * The owners of `ids` (agents, at most MAX_LOOKUP), from the directory in one read: an agent
 * can be another Tenant's, whose retirement isn't recorded here, and a retired agent has no one to
 * answer for it. An agent's home is noted while it's at hand, so an accepted
 * grant reaches its views.
 */
async function agentOwners(
  context: Tenant.Context,
  ids: readonly number[],
): Promise<Map<number, AgentOwner>> {
  const out = new Map<number, AgentOwner>();
  if (ids.length === 0) return out;
  // Whether each is retired is decided from here: read as it stands, not as a replica has it.
  const agents = await agentsByIdsNow(context.directory, ids);
  for (const id of ids) {
    const agent = agents.get(id);
    if (agent === undefined || agent.retiredAt !== undefined) continue;
    ReachSql.putAgentHome(context.sql, id, agent.ownerId);
    out.set(id, {
      ownerId: agent.ownerId,
      org: agent.ownerType === "Organization",
    });
  }
  return out;
}

/**
 * Of `orgIds`, the organizations `p` owns: this Tenant's own owners are known here; each other org's
 * Tenant is asked once (1 each), the first MAX_OWNING_ORGS_ASKED of them. `omitted` when some went
 * unasked or didn't answer.
 */
async function ownedOrgs(
  access: Tenant.ContextAccess,
  p: Principal,
  orgIds: readonly number[],
): Promise<{ readonly owned: ReadonlySet<number>; readonly omitted: boolean }> {
  const { context } = access;
  const here = context.entity.tenantId;
  const owned = new Set<number>();
  if (orgIds.includes(here) && TenantAuth.isOwner(access, p)) owned.add(here);
  const others = [...new Set(orgIds)].filter((id) => id !== here);
  const asked = others.slice(0, MAX_OWNING_ORGS_ASKED);
  // An org whose Tenant doesn't answer (gone, or not made yet) reads as not owned, and its agents'
  // invitations as possibly missing: one failing org never fails the read.
  const answers = await Promise.all(
    asked.map(async (orgId): Promise<number | "failed" | null> => {
      try {
        const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
          sub: { kind: "service", purpose: "members", anonymous: true },
          rid: crypto.randomUUID(),
        });
        const which = await TenantClient.membersWhich(
          { TenantDomain: context.env.TenantDomain, token },
          { tenantId: orgId },
          { ids: [p.id] },
        );
        return which.owners.includes(p.id) ? orgId : null;
      } catch (error) {
        console.error(
          failureLine(
            "invitations: org t" + String(orgId) + " didn't answer",
            error,
          ),
        );
        return "failed";
      }
    }),
  );
  let failed = false;
  for (const a of answers)
    if (a === "failed") failed = true;
    else if (a !== null) owned.add(a);
  return { owned, omitted: failed || asked.length < others.length };
}

/**
 * The agents among `ids` (at most MAX_LOOKUP) that `p` answers for: a person's own, and an org's
 * where `p` owns the org. Only a person answers for an agent.
 */
async function agentsAnswered(
  access: Tenant.ContextAccess,
  p: Principal,
  ids: readonly number[],
): Promise<{
  readonly agents: ReadonlySet<number>;
  readonly omitted: boolean;
}> {
  if (p.kind !== "user" || ids.length === 0)
    return { agents: new Set(), omitted: false };
  const owners = await agentOwners(access.context, ids);
  const orgIds = [...owners.values()]
    .filter((o) => o.org)
    .map((o) => o.ownerId);
  const { owned, omitted } =
    orgIds.length === 0
      ? { owned: new Set<number>(), omitted: false }
      : await ownedOrgs(access, p, orgIds);
  const agents = new Set<number>();
  for (const [id, o] of owners)
    if (o.ownerId === p.id || (o.org && owned.has(o.ownerId))) agents.add(id);
  return { agents, omitted };
}

/**
 * Whether `p` answers for the invitee: a person for an agent they own, or an owner of the org that
 * owns it, while it isn't retired. The agent's owner from the directory (1); another org asked (1).
 */
async function answersFor(
  access: Tenant.ContextAccess,
  p: Principal,
  inviteeId: number,
): Promise<boolean> {
  if (p.id === inviteeId || !isAgentId(inviteeId)) return false;
  return (await agentsAnswered(access, p, [inviteeId])).agents.has(inviteeId);
}

/**
 * `POST /reach/invitations/:inviteId/accept`: the invitee, or whoever answers for an invited agent
 * (its person, or an owner of its organization); the invitation goes and the membership or grant is the invitee's, written in one
 * transaction. 410 once expired.
 */
async function accept(
  access: Tenant.ContextAccess,
  inviteId: number,
  now: number,
): Promise<Member | null> {
  const context = access.context;
  const p = TenantAuth.principalOf(access);
  TenantAuth.requireOwnCredential(p);
  // Whether the caller answers for the invitee is settled before the transaction (it may read the
  // directory); the row is read again inside it, so a change between is seen.
  const before = ReachSql.selectInvitation(context.sql, inviteId);
  const forAgent =
    before !== undefined && (await answersFor(access, p, before.inviteeId));
  // Accepting one made while they weren't a member, once they are, ends it and changes nothing.
  const answer = AuditActs.byCaller(
    access,
    now,
    (): Member | null | "already-a-member" => {
      const row = ReachSql.selectInvitation(context.sql, inviteId);
      if (row === undefined)
        return refuse(404, "not-found", "No such invitation");
      if (
        row.inviteeId !== p.id &&
        !(forAgent && row.inviteeId === before.inviteeId)
      )
        return refuse(
          403,
          "not-the-invitee",
          "Only the invitee, or whoever owns an invited agent (its person, or an owner of its organization), may accept",
        );
      if (row.kind === "org" && (row.inviteeId !== p.id || p.kind !== "user"))
        return refuse(
          422,
          "not-a-user",
          "Only a person accepts an invitation to an organization",
        );
      if (row.expiresAt <= now) {
        ReachSql.removeInvitation(context.sql, inviteId);
        return refuse(410, "invitation-expired", "This invitation has expired");
      }
      // They left the organization since they were asked, and it hasn't gone yet.
      if (
        row.kind === "repo" &&
        AccessSetSql.leftSince(context.sql, row.inviteeId, row.createdAt)
      )
        return refuse(404, "not-found", "No such invitation");
      // Their own went with the block (BlocksOps.put); this is their agent's, or one an agent of theirs answers.
      if (BlocksSql.anyBlocked(context.sql, [p.id, ...p.chain, row.inviteeId]))
        return refuse(404, "not-found", "No such invitation");
      ReachSql.removeInvitation(context.sql, inviteId);
      ViewsOps.uninvited(context, row.inviteeId, row, now);
      ReachAskersOps.changed(context);
      if (row.kind === "org") {
        if (ReachSql.selectMember(context.sql, p.id) !== undefined)
          return "already-a-member";
        const memberRole: MemberRole =
          row.role === "owner" ? "owner" : "member";
        const m = ReachSql.putMember(context.sql, p.id, memberRole);
        OwnersOps.queueAt(context, now);
        ViewsOps.standingChanged(context, p.id, now);
        ReachLoginsOps.joined(context, now);
        ReachPersonToldOps.queue(context, {
          accountId: p.id,
          changed: { kind: "org", from: null },
          by: p.id,
          at: now,
        });
        return { accountId: m.accountId, role: m.role, state: "active" };
      }
      if (
        row.repoId !== null &&
        row.role !== "owner" &&
        row.role !== "member"
      ) {
        const from =
          ReachSql.selectAccess(context.sql, row.repoId, row.inviteeId)?.role ??
          null;
        ReachToldOps.queue(
          access,
          row.repoId,
          { accountId: row.inviteeId, from, to: row.role },
          now,
        );
        ReachSql.putAccess(
          context.sql,
          row.repoId,
          row.inviteeId,
          {
            role: row.role,
            refs: ReachSql.patterns(row.refs),
            paths: ReachSql.patterns(row.paths),
          },
          AccessSetSql.timeAfterMarks(context.sql, now),
          // Invited by a person, or accepted by one for it: theirs to have given.
          isAgentId(row.invitedBy) ? giverRoot(access) : null,
        );
        if (!isAgentId(row.invitedBy))
          ReachSql.setMadeGiven(context.sql, row.repoId);
        ReachPersonToldOps.queue(context, {
          accountId: row.inviteeId,
          changed: { kind: "repo", repoId: row.repoId, from },
          by: p.id,
          at: now,
        });
        ViewsOps.standingChanged(context, row.inviteeId, now);
        ViewsOps.grantChanged(
          context,
          row.repoId,
          row.inviteeId,
          row.role,
          now,
        );
        ReachLoginsOps.joined(context, now);
      }
      return null;
    },
  );
  // Gone from the invitee's list, and what it gave them there, on their next read.
  if (before !== undefined)
    await ViewsOps.deliverNow(context, before.inviteeId);
  if (answer === "already-a-member")
    return refuse(422, "already-a-member", ALREADY_A_MEMBER);
  return answer;
}

export {
  EVERYWHERE_PAGE,
  agentAll,
  everywhere,
  losing,
  putAgentAll,
  removeAgentAll,
};
export type { MembersPage };
export {
  blockedRoles,
  endDeletedRoles,
  broughtEnded,
  broughtVisibility,
  putWritersBring,
  writersBring,
  judgedRank,
  narrowTo,
  overtaken,
  putStanding,
  agentWithin,
  retired,
  revoked,
  answersFor,
  putMemberByAdmin,
  members,
  publicMember,
  setPublic,
  approvers,
  assignable,
  bulkAccess,
  giveNamed,
  requireOwnRole,
  roles,
  rolesSeen,
  mentioned,
  teamsThatOpen,
  teamsWhich,
  expandTeams,
  INVITATION_MS,
  MAX_INVITATIONS,
  accept,
  createTeam,
  standingOf,
  invitations,
  invite,
  nameOwner,
  people,
  peopleByRole,
  personsOf,
  users,
  putAccess,
  putBase,
  baseOnly,
  putMember,
  putTeam,
  putTeamGrant,
  teamBySlug,
  teamGrantBySlug,
  putTeamMember,
  removeAccess,
  putAccessByAdmin,
  putAccessByProgram,
  shutOutOf,
  grants,
  putBaseByAdmin,
  mayCreate,
  made,
  madeBy,
  placeMade,
  requireMayMake,
  removeInvitation,
  removeMember,
  removeTeam,
  removeTeamGrant,
  removeTeamMember,
  role,
  teamGone,
  which,
};
export type { BlockedRolesMessage, BroughtEndedMessage, TeamGoneMessage };
