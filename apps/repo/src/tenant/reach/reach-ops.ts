// The reach aspect's ops: the one rule's answers, and the org's
// membership, teams, base role, grants and invitations, of which this Tenant is the single writer.
// Each write checks its invariant in the same transaction that writes it (last owner, a member must
// be a person, a team member must be an org member, only the invitee accepts), and bumps the epoch
// when it changes a rule input, so every older cached signature misses.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Principal } from "@githost/lib/claims";
import type * as Usage from "../usage/usage.ts";
import { excessOfToken } from "@githost/lib/grant";
import { HttpError } from "@githost/lib/http-error";
import { pastCounting } from "@githost/lib/page-skip";
import { countItems } from "@githost/lib/row-meter-part";
import {
  AGENT_IDS,
  isAgentId,
  MAX_LOOKUP,
  agentNamed,
  agentsByIdsNow,
  ownersOfAgents,
} from "@githost/directory/read";
import { ownersWhoAct } from "@githost/directory/org-owners";
import { mintRepoSeal } from "../../repo/mint.ts";
import type * as Directory from "../directory/directory.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as OrgCodespacesSql from "../org-codespaces/org-codespaces-sql.ts";
import * as TenantClient from "../tenant-client.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "../audit-acts.ts";
import * as ViewsOps from "../views/views-ops.ts";
import {
  beforeOf,
  isCutOff,
  isNoGrant,
  lastInTurn,
  narrowerOf,
  served,
  storedGrant,
} from "./reach-grant.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as MadeOps from "./made-ops.ts";
import * as ReachAskersOps from "./reach-askers-ops.ts";
import * as TeamRanksOps from "./team-ranks-ops.ts";
import * as ReachInvitedOps from "./reach-invited-ops.ts";
import * as ReachLoginsOps from "./reach-logins-ops.ts";
import * as MadeRepos from "./made-repos.ts";
import * as OwnersOps from "./owners-ops.ts";
import * as OwnersSql from "./owners-sql.ts";
import * as ReachSql from "./reach-sql.ts";
import * as AccessSetOps from "./access-set-ops.ts";
import * as AccessSetSql from "./access-set-sql.ts";
import * as ReachAgentToldOps from "./reach-agent-told-ops.ts";
import * as ReachToldOps from "./reach-told-ops.ts";
import {
  MAX_BULK_GRANTS,
  type NamedAnswer,
  type NamedBody,
  type WritersBringAnswer,
  MAX_CHAIN,
  MAX_ROLES_ACCOUNTS,
  MAX_ROLES_REPOS,
  MAX_WHICH,
  MAX_OWNING_ORGS_ASKED,
  MAX_MENTION_TEAMS,
  MAX_TEAM_MENTION_PAGE,
  ROLES,
  type AgentGrant,
  type ServedGrant,
  type AgentStop,
  type BulkAccessBody,
  type EndAnswer,
  type GrantAnswer,
  type GrantChange,
  type GrantPut,
  type GrantScope,
  type GrantsAnswer,
  type AgentsAllAnswer,
  type ShutOutAnswer,
  type Invitation,
  type InvitationAsk,
  type InvitationCreate,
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
  type InvitationsQuery,
  type RolesAnswer,
  type Team,
  type TeamRole,
  type TeamsWhichAnswer,
  type TeamsExpandAnswer,
  type WhichAnswer,
  type MentionedAnswer,
  type MentionedQuery,
  type BaseRestore,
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
        login: loginOf(context, person),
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
      : await TenantAuth.homeGrant(context, q.accountId, q.homeId);
  if (home !== null && q.homeId !== context.entity.tenantId)
    MadeOps.visited(context, q.repoId, q.accountId, q.chain, home, Date.now());
  return {
    role: ReachSql.roleAt(lowest),
    inside: lowest > 0,
    epoch,
    refs,
    paths,
    named,
    countsAs: countsAs(context, q.repoId, accounts),
    cappedBy: cappedBy(context, accounts, ranks),
    grantVersion: home?.version ?? null,
    grant:
      home === null || home.grant === null
        ? null
        : { ...home.grant, version: home.version },
    stopped: home?.stopped ?? null,
    teams:
      context.entity.kind === "Organization"
        ? ReachSql.teamsOf(sql, q.accountId)
        : [],
  };
}

/**
 * `GET /reach/grants/:accountId`: an agent homed here, its grant and version. 404 for any other
 * account, and for an agent whose grant hasn't arrived: the caller refuses it (fail closed).
 */
function grantOf(context: Tenant.Context, accountId: number): GrantAnswer {
  const a = DirectorySql.selectAccount(context.sql, accountId);
  const row =
    a === undefined || a.kind !== "Bot"
      ? undefined
      : ReachSql.selectGrant(context.sql, accountId);
  const grant = row === undefined ? undefined : storedGrant(row.limits);
  if (row === undefined || grant === undefined)
    return refuse(
      404,
      "not-found",
      "No such agent here, or no grant for it yet",
    );
  return {
    accountId,
    version: row.version,
    grant: served(context.entity.kind, grant, row.early),
    stopped: row.stopped,
    stoppedBy: row.stoppedBy,
    resumedAt: row.resumedAt,
    retiredAt: row.retiredAt,
  };
}

/**
 * `GET /reach/grants/:accountId/backup`: when an agent homed here last had its access end, for its backup
 * (null: never). 404 as grantOf.
 */
function endOf(context: Tenant.Context, accountId: number): EndAnswer {
  const a = DirectorySql.selectAccount(context.sql, accountId);
  const row =
    a === undefined || a.kind !== "Bot"
      ? undefined
      : ReachSql.selectGrant(context.sql, accountId);
  if (row === undefined)
    return refuse(
      404,
      "not-found",
      "No such agent here, or no grant for it yet",
    );
  return { endedAt: row.endedAt };
}

/** The most repositories a restore names as having given an agent keys: reach-keys-ops.ts's MAX_AGENT_KEYS. */
const MAX_HOME_KEY_REPOS = 100;

/**
 * `PUT /reach/grants/:accountId/backup`, by the instance's restore alone, once the agent's grants and
 * repositories are back: what its home keeps of it that the backup has elsewhere. `endedAt`, when its
 * access last ended where it was backed up, in place of any end the restore's own steps made here (an
 * empty grant, a revocation, a grant given before its creator's); absent, the end stays as it is.
 * `keyRepos`, the repositories here whose restored keys were given to it, which a session asks for them.
 */
function restoreHome(
  context: Tenant.Context,
  accountId: number,
  body: unknown,
): EndAnswer {
  const field = (name: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, name)
      : undefined;
  const endedAt = field("endedAt");
  const keyRepos = field("keyRepos");
  if (
    endedAt !== undefined &&
    endedAt !== null &&
    !(
      typeof endedAt === "number" &&
      Number.isSafeInteger(endedAt) &&
      endedAt > 0
    )
  )
    return refuse(422, "invalid", "endedAt: absent, null or a time in ms");
  if (
    !Array.isArray(keyRepos) ||
    keyRepos.length > MAX_HOME_KEY_REPOS ||
    !keyRepos.every(
      (r): r is number =>
        typeof r === "number" && Number.isSafeInteger(r) && r > 0,
    )
  )
    return refuse(
      422,
      "invalid",
      `keyRepos: at most ${String(MAX_HOME_KEY_REPOS)} repository ids`,
    );
  const { sql } = context;
  const a = DirectorySql.selectAccount(sql, accountId);
  const row =
    a === undefined || a.kind !== "Bot"
      ? undefined
      : ReachSql.selectGrant(sql, accountId);
  if (row === undefined)
    return refuse(
      404,
      "not-found",
      "No such agent here, or no grant for it yet",
    );
  if (endedAt !== undefined) ReachSql.setEndedAt(sql, accountId, endedAt);
  for (const repoId of keyRepos)
    ReachSql.insertAgentKeys(sql, accountId, repoId);
  return { endedAt: endedAt === undefined ? row.endedAt : endedAt };
}

/**
 * An agent's grant, as its Account's stream delivered it: kept, with when the agent began again if
 * this ends a stop or a revocation. An older version than the one held changes nothing: false.
 */
function putGrant(
  context: Tenant.Context,
  accountId: number,
  next: {
    readonly version: number;
    readonly grant: AgentGrant | null | "unreadable";
    readonly stopped: AgentStop | null;
    /** Heard before its turn: the last one that came in turn, as ReachSql.selectInTurn has it. */
    readonly inTurn?: string | undefined;
    /** A restore's first grant: when the agent's access last ended where it was backed up (null: never). */
    readonly restoredEnd?: number | null | undefined;
  },
  now: number,
): boolean {
  const { sql } = context;
  const { version, stopped } = next;
  const old = ReachSql.selectGrant(sql, accountId);
  const inTurn = ReachSql.selectInTurn(sql, accountId);
  // A grant that replaces one, or a cap whose turn has come: the repositories here forget what they hold.
  if (
    old !== undefined &&
    (version > old.version || (version === old.version && inTurn !== undefined))
  )
    ReachAskersOps.changed(context);
  const wasCutOff =
    old !== undefined &&
    isCutOff({ grant: storedGrant(old.limits), stopped: old.stopped });
  const isNow = isCutOff({
    grant: next.grant === "unreadable" ? undefined : next.grant,
    stopped,
  });
  const began = wasCutOff && !isNow;
  // An older version than the one held, replayed or late, changes nothing here either.
  const stale = old !== undefined && version < old.version;
  // The empty grant a restore makes an agent with, at a home that never held it, isn't an ending: its end
  // is the one its backup carried, kept as it is, so what was given before it stays over and what was
  // given since is the agent's again. Nothing is audited or taken for it: that ending, if any, happened
  // where it was backed up. Only the first grant a home hears; every other is the live rule's.
  const restored = old === undefined ? next.restoredEnd : undefined;
  const ended =
    restored === undefined &&
    !stale &&
    next.grant !== null &&
    next.grant !== "unreadable" &&
    isNoGrant(next.grant);
  // Revoked or retired: what it made isn't its again if it's restored, whatever it's given then.
  if (ended)
    AuditActs.following(context, now, "agent-ended", () =>
      ReachSql.deleteMadeRepos(sql, accountId),
    );
  const given = next.grant === null ? null : JSON.stringify(next.grant);
  const limits =
    next.grant === null || next.grant === "unreadable"
      ? given
      : JSON.stringify(MadeRepos.withMade(sql, accountId, next.grant));
  ReachSql.putGrant(sql, accountId, {
    version,
    // An unreadable grant keeps its version with limits that read as no grant, so the agent is
    // refused until a readable one arrives.
    limits,
    given: limits === given ? null : given,
    stopped,
    stoppedBy: isNow ? (stopped?.by ?? null) : (old?.stoppedBy ?? null),
    resumedAt: began ? now : (old?.resumedAt ?? null),
    // Revoked or retired: what it was given until now isn't its again if it's restored.
    endedAt: restored !== undefined ? restored : ended ? now : null,
    inTurn: next.inTurn ?? null,
    before: beforeOf(old, inTurn, next.grant, next.inTurn !== undefined),
  });
  // An organization's agent's rows follow its grants in turn, and its rows are what it reaches (githost#609). One
  // heard early is only a cap, so what it adds is given in its turn, at the same version.
  if (
    next.inTurn === undefined &&
    old !== undefined &&
    !stale &&
    (version > old.version || inTurn !== undefined)
  )
    followed(
      context,
      accountId,
      inTurn === undefined ? storedGrant(old.limits) : lastInTurn(inTurn),
      next.grant,
      now,
      old.before,
    );
  return !stale;
}

/**
 * In its turn, what an organization's agent is given here follows its grant `is` from `was`, the one
 * before it, each with what the agent made (withMade), which its rows have already. `before`: the last
 * that allowed something, where `was` allows nothing (beforeOf).
 */
function followed(
  context: Tenant.Context,
  accountId: number,
  was: AgentGrant | null | undefined,
  is: AgentGrant | null | "unreadable",
  now: number,
  before: string | null,
): void {
  if (is === "unreadable") return;
  const made = (grant: AgentGrant): AgentGrant =>
    MadeRepos.withMade(context.sql, accountId, grant);
  AccessSetOps.regranted(
    context,
    accountId,
    was === undefined || was === null ? was : made(was),
    is === null ? null : made(is),
    now,
    before === null ? undefined : lastInTurn(before),
  );
}

/**
 * A grant whose turn came after a newer one was heard early (narrowTo). The newer one stands. What the
 * agent is given follows this one all the same, as the stream's order has it, under the newer one's cap.
 * And it still does what can't be undone: an end forgets what the agent made and was given until then, and
 * a stop or an end keeps off what it had set going. As of the event, not now, so what it's given or
 * does since it was restored stays. Only for an event in its turn while one was heard early: an older
 * one arriving late or replayed, with nothing heard ahead of it, changes nothing, as in putGrant.
 *
 * Two edges, both only while the home was behind. A repository the agent made once restored is forgotten
 * too, since nothing kept says when it was made; its grant or a person can give it back. A role given
 * between the end and the home hearing of it stays: it was given to an agent already ended, on purpose.
 */
function overtaken(
  context: Tenant.Context,
  accountId: number,
  was: {
    readonly at: number;
    readonly grant: AgentGrant | null | "unreadable";
    readonly stopped: AgentStop | null;
  },
  now: number,
): void {
  const { grant, stopped } = was;
  const { sql } = context;
  const inTurn = ReachSql.selectInTurn(sql, accountId);
  if (inTurn === undefined) return;
  const held = ReachSql.selectGrant(sql, accountId);
  followed(
    context,
    accountId,
    lastInTurn(inTurn),
    grant,
    now,
    held?.before ?? null,
  );
  ReachSql.setInTurn(
    sql,
    accountId,
    JSON.stringify(grant),
    beforeOf(held, inTurn, grant, false),
  );
  if (!isCutOff({ grant: grant === "unreadable" ? undefined : grant, stopped }))
    return;
  const ended = grant !== null && grant !== "unreadable" && isNoGrant(grant);
  if (ended) {
    AuditActs.following(context, now, "agent-ended", () =>
      ReachSql.deleteMadeRepos(sql, accountId),
    );
    MadeRepos.joined(sql, accountId);
  }
  ReachSql.putOvertaken(sql, accountId, {
    at: was.at,
    ended,
    stoppedBy: stopped?.by ?? null,
  });
  // Held by the repositories too: what's going there is judged by when it began again.
  ReachAskersOps.changed(context);
}

/**
 * What both grants allow here (narrowerOf). An organization's agent with no grant has the least of any,
 * what members read (AccessSetOps.grantCap), so beside one that has a grant it's that grant, to read.
 */
function narrower(
  context: Tenant.Context,
  a: AgentGrant | null,
  b: AgentGrant | null,
): AgentGrant | null | "unreadable" {
  const both = narrowerOf(a, b);
  if (
    context.entity.kind !== "Organization" ||
    (a === null) === (b === null) ||
    both === null ||
    both === "unreadable" ||
    isNoGrant(both)
  )
    return both;
  if (AccessSetOps.grantCap(context, null) === 0) return "unreadable";
  return {
    ...both,
    scopes: Object.fromEntries(
      Object.keys(both.scopes).map((name) => [name, "read"] as const),
    ),
    makesRepos: false,
  };
}

/**
 * A grant heard before its turn (ingest's narrowAhead): what it takes away, at its version, and
 * nothing it adds. No more than the one held, whoever lifts a stop included, until its turn comes and
 * puts it whole at the same version. Nothing for an agent with none here, which is refused already,
 * or for a version held.
 */
function narrowTo(
  context: Tenant.Context,
  accountId: number,
  next: {
    readonly version: number;
    readonly grant: AgentGrant | null | "unreadable";
    readonly stopped: AgentStop | null;
  },
  now: number,
): void {
  const held = ReachSql.selectGrant(context.sql, accountId);
  if (held === undefined || next.version <= held.version) return;
  // As auth gave it, so what the agent made stays apart (made-repos.ts) and an end can take it back.
  const given = ReachSql.selectGiven(context.sql, accountId) ?? null;
  const had = storedGrant(given);
  putGrant(
    context,
    accountId,
    {
      version: next.version,
      grant:
        had === undefined || next.grant === "unreadable"
          ? "unreadable"
          : narrower(context, had, next.grant),
      stopped: next.stopped ?? held.stopped,
      inTurn: ReachSql.selectInTurn(context.sql, accountId) ?? given ?? "null",
    },
    now,
  );
}

/**
 * An agent homed here was retired, as its Account's stream says before the grant that closes it. One
 * that might act until now leaves the runs it set going to finish (GrantAnswer.retiredAt); one
 * stopped or revoked already had them cut off, and stays so.
 */
function retired(
  context: Tenant.Context,
  accountId: number,
  now: number,
): void {
  const { sql } = context;
  const held = ReachSql.selectGrant(sql, accountId);
  if (held === undefined) return;
  if (!isCutOff({ grant: storedGrant(held.limits), stopped: held.stopped }))
    ReachSql.setRetired(sql, accountId, now);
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
 * or anyone could name any agent on any public repository. No subrequests.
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
  return {
    reads,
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
 * learned first, as restoreAccess does, so the grant reaches its lists (/user/repos, search): one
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
  });
}

/** Each grant written as an unrestricted direct grant, in the caller's transaction. */
function grantWhole(
  context: Tenant.Context,
  repoId: number,
  grants: BulkAccessBody["grants"],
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
 * person): the maker becomes its admin (an organization's own agent, what its grant gives: AccessSetOps.madeRole), in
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
  const own: BulkAccessBody["grants"] =
    role === null ? [] : [{ id: maker, role }];
  AuditActs.following(
    context,
    now,
    "repository-made",
    () => {
      // Nobody outside its tree gave it this, so in a required review it counts as before.
      grantWhole(context, repoId, own, now, rootOf(makers));
      // It reaches what it made, besides the repositories its grant names.
      const agents = own.map((o) => o.id).filter(isAgentId);
      ReachSql.insertMadeRepo(context.sql, agents, repoId);
      for (const id of agents) MadeRepos.joined(context.sql, id);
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
  asked:
    | { readonly slugs: readonly string[] }
    | { readonly ids: readonly number[] },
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
 * most one page of each team, however big they are. An unknown slug is left out.
 */
function expandTeams(
  context: Tenant.Context,
  slugs: readonly string[],
  actorId: number,
  after: number,
): TeamsExpandAnswer {
  if (slugs.length > MAX_MENTION_TEAMS)
    refuse(
      422,
      "too-many-slugs",
      "At most " + String(MAX_MENTION_TEAMS) + " team slugs",
    );
  // Only the org's member reaches its teams by a mention (main's readersOf).
  if (ReachSql.selectMember(context.sql, actorId) === undefined)
    return { members: [], next: null };
  const found = new Set(
    ReachSql.teamsBySlugs(context.sql, slugs).flatMap((t) =>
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
 * An agent made a member, at once: the organization or the inviter owns it, so its owner is the one asking, so
 * there's no one to invite. It holds what a member holds (the base role, and its teams'), capped as ever by its chain
 * and its own grant. Never an owner: an organization comes back to a person, and an agent that could remove its
 * people or be its last owner wouldn't. Another account's agent is refused: its owner isn't here to agree.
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
  const owner = agentOwner(context, accountId, home);
  if (owner === null) return refuse(404, "not-found", "No such user or agent");
  if (owner !== context.entity.tenantId && owner !== caller.id)
    refuse(
      422,
      "not-yours",
      "An organization takes its own agents and yours as members, not another person's",
    );
  return writeAgentMember(access, accountId, home, now);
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

/** An agent's member row written, and its home told, in one transaction; a member already is as it was. */
function writeAgentMember(
  access: Tenant.ContextAccess,
  accountId: number,
  learned: number | null,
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
      if (learned !== null)
        ReachSql.putAgentHome(context.sql, accountId, learned);
      ReachSql.putMember(context.sql, accountId, "member");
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
      underDailyLimit(context.sql, 0, now);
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
      ReachInvitedOps.queue(context, invitation);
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
 * `PUT /reach/members/:accountId/restore` (S(api, admin), a site administrator's restore from a
 * backup): the member written with its role as it was, with no invitation (main's restored add).
 * An open invitation to the org for them goes. An agent comes back as a member once its owner has, and
 * the last owner isn't demoted. The home a change goes to (null: none), which the route delivers to
 * before it answers.
 */
async function restoreMember(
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
    const owner = agentOwner(context, accountId, learned);
    // As removeMember keeps it: a person's agent is a member only while they are.
    if (
      owner === null ||
      (owner !== context.entity.tenantId &&
        ReachSql.selectMember(context.sql, owner) === undefined)
    )
      refuse(
        422,
        "not-a-member",
        "The agent's owner isn't a member here: restore them first",
      );
    return writeAgentMember(access, accountId, learned, now, "restored");
  }
  const known = DirectorySql.selectAccount(context.sql, accountId);
  if (known !== undefined && known.kind !== "User")
    refuse(422, "not-a-user", NOT_A_MEMBER);
  const others =
    memberRole === "owner" ? NOBODY : await othersIfOwner(context, accountId);
  return AuditActs.byCaller(
    access,
    now,
    () => {
      if (
        memberRole !== "owner" &&
        ReachSql.selectMember(context.sql, accountId)?.role === "owner"
      )
        OwnersOps.requireAnother(context, accountId, others);
      return joinAs(context, accountId, memberRole, now);
    },
    "restored",
  );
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
 * to the org for them goes. Their home hears it (the number returned; null: nothing to tell).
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
 * `DELETE /reach/members/:accountId`: an owner removes a member, or a member leaves. The home the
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
  if (p.id === accountId && !keep) TenantAuth.requireFullCredential(p);
  else TenantAuth.requireOwner(access, "write");
  const others = await othersIfOwner(context, accountId);
  const path = await AccessSetOps.pathOf(context, accountId);
  return AuditActs.byCaller(access, now, (): number | null => {
    // Again, since the directory was asked in between: the caller may own this no longer.
    if (p.id !== accountId || keep) TenantAuth.requireOwner(access, "write");
    const current = ReachSql.selectMember(context.sql, accountId);
    if (current === undefined)
      return keep
        ? refuse(
            403,
            "not-a-member",
            "Only a member of the organization is made an outside collaborator",
          )
        : null;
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
    // Added back later, they aren't chosen again. One kept as a collaborator stays as chosen as they were.
    if (!keep) OrgCodespacesSql.unchoose(context.sql, [accountId]);
    // What they were given here goes with them, refused from this act on.
    AccessSetOps.left(context, accountId, path, now, keep);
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
 * `PUT /reach/restore/base` (S(api, admin)): the organization's base role with no owner asked, as a
 * backup had it (`restored`: its owners come back after it, scripts/backup.ts), or on one a site
 * administrator made with none yet (`organization-made`). The audit log says which.
 */
function restoreBase(
  access: Tenant.ContextAccess,
  base: Role | null,
  why: BaseRestore["why"],
): void {
  const { context } = access;
  requireOrg(context);
  AuditActs.byCaller(
    access,
    Date.now(),
    () => {
      ReachSql.putBase(context.sql, base);
      ReachAskersOps.changed(context);
    },
    why,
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
  AuditActs.byCaller(access, Date.now(), () => {
    if (ReachSql.removeTeamMember(context.sql, teamId, accountId))
      ReachAskersOps.changed(context);
  });
}

function requireRepo(context: Tenant.Context, repoId: number): void {
  if (DirectorySql.selectRepo(context.sql, repoId) === undefined)
    refuse(404, "not-found", "Not Found");
}

/**
 * A repository's admin or a site administrator's backup, of one that's here. The backup reads a `deleted`
 * one's too, where the directory says it is: that one has left the listing, while who had access stays
 * until it's purged (unlistRepo), for whoever undeletes it. A repository missing otherwise is refused, so
 * a backup never saves a lost row as one nobody has access to.
 */
function requireRepoOrBackup(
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
  | "admin-set"
  | "too-many";

/**
 * Why the caller can't bring their own agent `agentId` here at `role` (githost#648), or null where they can:
 * a person, not an agent, holding at least write here, and at least `role`, on a credential that may write
 * its contents. Never admin, which only an administrator gives. Never while an administrator keeps the agent
 * out (shut_out) or has set its role, and never past MAX_BROUGHT of theirs. Whose the agent is, the caller has checked; read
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
  if (ReachSql.isShutOut(sql, repoId, agentId)) return "removed";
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
        "This organization doesn't let people bring their own agents to its private repositories: ask an administrator to give this one a role",
      );
    case "removed":
      return refuse(
        403,
        "agent-removed",
        "An administrator took this agent off here, so only an administrator can give it a role again",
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
   * accepting an invitation, has its role changed directly: its owner agreed to it working here, and its grant
   * still caps it. Newly giving one a role is an invitation.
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
  if (isAgentId(accountId)) {
    const homeId = agentOwner(context, accountId, home);
    // Before its home is asked: a stranger's agent's grant is nobody's business here.
    requireTheirs(homeId);
    requireBringer(brought, homeId);
    if (homeId !== null)
      requireGrantTakes(
        context,
        await grantAtHome(context, accountId, homeId),
        homeId,
        repoId,
        change.role,
      );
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
    withinBringer(sql, repoId, bringer, change),
    home,
    path,
    undefined,
    undefined,
    bringer,
  );
}

/**
 * A role a person brings their agent at, within their own limits here (githost#648): a limit they don't
 * name is theirs, and one they name lies inside theirs, or it's refused.
 */
function withinBringer(
  sql: SqlStorage,
  repoId: number,
  personId: number,
  change: GrantChange,
): GrantChange {
  // Their own row alone: an invitation they haven't accepted gives their agent nothing.
  const row = ReachSql.selectAccess(sql, repoId, personId);
  const theirs = {
    refs: row === undefined ? null : ReachSql.patterns(row.refs),
    paths: row === undefined ? null : ReachSql.patterns(row.paths),
  };
  const within = (
    asked: readonly string[] | null | undefined,
    held: readonly string[] | null,
    name: string,
  ): readonly string[] | null => {
    if (held === null) return asked ?? null;
    if (asked === undefined || asked === null) return held;
    if (!asked.every((x) => held.includes(x)))
      refuse(
        403,
        "forbidden",
        "Your own " +
          name +
          " here don't reach that far, so your agent's can't (a narrower one inside yours isn't taken yet: name one of yours)",
      );
    return asked;
  };
  return {
    ...change,
    refs: within(change.refs, theirs.refs, "refs"),
    paths: within(change.paths, theirs.paths, "paths"),
  };
}

/**
 * `POST /reach/named`: the repositories a person names as they make an agent, given to it at once, each as
 * putAccess gives one, by what the person's own credential may do there now (githost#648). One it may not is
 * left out and said, never the rest. Only for an agent of the person's own: it answers to nobody else here.
 * auth says the role, the most the new agent's grant takes.
 */
async function giveNamed(
  access: Tenant.ContextAccess,
  body: NamedBody,
): Promise<NamedAnswer> {
  const { context } = access;
  const { agentId, role } = body;
  if (body.repos.length > MAX_BULK_GRANTS)
    refuse(
      422,
      "too-many-grants",
      "At most " + String(MAX_BULK_GRANTS) + " repositories",
    );
  // Held per repository it names (the route's `each`).
  countItems(body.repos.length);
  const p = TenantAuth.principalOf(access);
  if (p.kind === "agent")
    refuse(403, "forbidden", "An agent hands down only what it has itself");
  /** Where the person writes and doesn't administer, they bring it themselves (githost#648). */
  const brings = new Set<number>();
  const judged = (): NamedAnswer => {
    brings.clear();
    const refused = body.repos.flatMap((repoId): NamedAnswer["refused"] => {
      const why = TenantAuth.notAdministered(access, repoId);
      if (why !== "not-admin") return why === null ? [] : [{ repoId, why }];
      // A new agent has no removal and nothing brought yet: 0 stands for it while asking.
      const not = cannotBring(access, repoId, agentId ?? 0, role);
      if (not === null) {
        brings.add(repoId);
        return [];
      }
      return [
        {
          repoId,
          why:
            not === "removed" || not === "too-many" || not === "org-no"
              ? not
              : "not-admin",
        },
      ];
    });
    const unseen = new Set(
      refused.flatMap((r) => (r.why === "not-found" ? [r.repoId] : [])),
    );
    const open = body.repos.filter(
      (repoId) =>
        !unseen.has(repoId) &&
        DirectorySql.selectRepo(context.sql, repoId)?.visibility === "public",
    );
    return { refused, open };
  };
  if (agentId === null) return judged();
  const home = await agentHomeToLearn(context, agentId);
  if (!isAgentId(agentId) || agentOwner(context, agentId, home) !== p.id)
    refuse(
      422,
      "invite-them",
      "This agent answers to somebody else: invite it",
    );
  const path = await AccessSetOps.pathOf(context, agentId);
  // Judged after the awaits, with the writes: nothing comes between.
  const answer = judged();
  const kept = new Set(answer.refused.map((r) => r.repoId));
  for (const repoId of body.repos)
    if (!kept.has(repoId))
      if (brings.has(repoId))
        writeAccess(
          access,
          repoId,
          agentId,
          withinBringer(context.sql, repoId, p.id, { role }),
          home,
          path,
          undefined,
          undefined,
          p.id,
        );
      else writeAccess(access, repoId, agentId, { role }, home, path);
  return answer;
}

/** An agent's grant at its home; null too where its home holds none yet, which refuses its requests itself. */
async function grantAtHome(
  context: Tenant.Context,
  accountId: number,
  homeId: number,
): Promise<ServedGrant | null> {
  try {
    return (await TenantAuth.homeGrant(context, accountId, homeId)).grant;
  } catch (error) {
    if (error instanceof HttpError && error.type === "no-grant") return null;
    throw error;
  }
}

/**
 * A role an agent's grant would leave without effect is refused, with what to change: a person's agent's
 * grant names the repositories it reaches, and an organization's own agent has at most the role its
 * grant's permissions give (AccessSetOps.grantCap). One that's revoked or retired has a grant of nothing, and keeps its rows for
 * when it's back, so it's given one as before
 * (docs/contributing/access.md).
 */
function requireGrantTakes(
  context: Tenant.Context,
  grant: ServedGrant | null,
  homeId: number,
  repoId: number,
  role: Role,
): void {
  if (grant === null || isNoGrant(grant)) return;
  if (Array.isArray(grant.repos) && !grant.repos.includes(repoId))
    refuse(
      422,
      "outside-grant",
      "This agent's grant lists the repositories it can use, and this isn't one, so a role here would do nothing. Add this repository to its grant, then set the role again",
    );
  if (
    context.entity.kind !== "Organization" ||
    homeId !== context.entity.tenantId
  )
    return;
  const most = AccessSetOps.grantCap(context, grant);
  if (ReachSql.rankOf(role) > most)
    refuse(
      422,
      "above-grant",
      "This agent's grant gives it at most " +
        String(ReachSql.roleAt(most)) +
        " on any repository, so " +
        role +
        " wouldn't last. Give its grant more first, or choose a lower role",
    );
}

/**
 * A role given on a token that manages an organization's agents ("agents: write"): up to what
 * the agent's grant gives and never admin, on a repository the token names, to an agent of this organization whose grant fits inside the
 * token, while its person owns the organization (this Tenant's row, now), so is an admin of its
 * every repository. Never a person, another owner's agent, or one that already holds admin here: a
 * leaked token must not bring anyone in, nor change who runs the repository. It needs no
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
  // Only an agent homed here has a grant row here: auth delivers each to its owner's Tenant.
  const row = isAgentId(accountId)
    ? ReachSql.selectGrant(sql, accountId)
    : undefined;
  const limits = row === undefined ? undefined : storedGrant(row.limits);
  if (limits === undefined)
    return TenantAuth.forbidden(
      "This token gives roles only to the organization's own agents",
    );
  // No grant is no limit. An empty one is what a revoked agent's home is told, and its own, which a
  // restore brings back, may be wider.
  if (
    limits === null ||
    Object.keys(limits.scopes).length === 0 ||
    excessOfToken(token, limits).length > 0
  )
    return TenantAuth.forbidden(
      "This agent's grant isn't inside the token's: it has none, is wider, or the agent is revoked",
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
 * back, by account id: a repository admin's, or a site administrator's backup.
 */
function grants(
  access: Tenant.ContextAccess,
  repoId: number,
  after: number,
  limit: number,
  deleted: boolean,
): GrantsAnswer {
  const { context } = access;
  requireRepoOrBackup(access, repoId, deleted);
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
 * export: a repository admin's, or a site administrator's backup.
 */
function shutOutOf(
  access: Tenant.ContextAccess,
  repoId: number,
  after: number,
  limit: number,
  deleted: boolean,
): ShutOutAnswer {
  const { context } = access;
  requireRepoOrBackup(access, repoId, deleted);
  const accountIds = ReachSql.listShutOut(context.sql, repoId, after, limit);
  return {
    accountIds,
    next: accountIds.length === limit ? (accountIds.at(-1) ?? null) : null,
  };
}

/**
 * The same route with a null role: an agent shut out again as it was. One given a role here since
 * stays in: a grant is what lets an agent back in.
 */
function restoreShutOut(
  access: Tenant.ContextAccess,
  repoId: number,
  accountId: number,
  now: number,
): void {
  const { context } = access;
  requireRepo(context, repoId);
  if (!isAgentId(accountId))
    refuse(400, "contract", "Only an agent is shut out: role can't be null");
  const change = () => {
    if (ReachSql.selectAccess(context.sql, repoId, accountId) !== undefined)
      return;
    if (ReachSql.shutOut(context.sql, repoId, accountId))
      ReachAskersOps.changed(context);
  };
  AuditActs.byCaller(access, now, change, "restored");
}

/**
 * `PUT /reach/restore/:repoId/:accountId` (S(api, admin), a site administrator's restore from a
 * backup): the grant written as it was, without the invitation a person new to the repository or
 * another owner's agent would otherwise need. An agent's home is learned as putAccess learns it (1).
 */
async function restoreAccess(
  access: Tenant.ContextAccess,
  repoId: number,
  accountId: number,
  grant: GrantPut,
  giverRoot: number | null,
): Promise<void> {
  const { context } = access;
  requireRepo(context, repoId);
  const home = await agentHomeToLearn(context, accountId);
  const path = await AccessSetOps.pathOf(context, accountId);
  writeAccess(
    access,
    repoId,
    accountId,
    grant,
    home,
    path,
    "restored",
    giverRoot,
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
  /** Who gave it, where it isn't the caller: a restore's, as the backup had it (null: a person). */
  root?: number | null,
  /**
   * Its own person, bringing it while writing here and not administering (githost#648). Judged again here, in
   * the write's own synchronous step: never past a removal, which only an administrator lifts.
   */
  broughtBy?: number,
): GrantPut {
  const { context } = access;
  const { sql } = context;
  const now = Date.now();
  if (broughtBy !== undefined) {
    const why = cannotBring(access, repoId, accountId, change.role);
    if (why !== null) refuseBringing(why);
  }
  return AuditActs.byCaller(
    access,
    now,
    () => {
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
      ReachSql.putAccess(
        sql,
        repoId,
        accountId,
        grant,
        givenAt,
        root !== undefined ? root : giverRoot(access),
        broughtBy ?? null,
      );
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
      );
      if (!isAgentId(accountId))
        narrowedFor(access, repoId, accountId, stood, grant, now);
      ReachAskersOps.changed(context);
      ViewsOps.standingChanged(context, accountId, now);
      ViewsOps.grantChanged(context, repoId, accountId, grant.role, now);
      ReachLoginsOps.joined(context, now);
      return grant;
    },
    why,
  );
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

/** Where an agent is giving a role, the first agent of its tree (the one a person made); else null. */
function giverRoot(access: Tenant.ContextAccess): number | null {
  const claims = access.opened?.claims;
  if (claims === undefined || claims.kind === "service") return null;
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
  TenantAuth.requireRepoAdmin(access, repoId);
  const path = isAgentId(accountId)
    ? (AccessSetSql.selectAccessPath(context.sql, repoId, accountId)
        ?.creatorPath ?? (await AccessSetOps.pathOf(context, accountId)))
    : null;
  // After the await: the caller's standing is read again, with the write.
  TenantAuth.requireRepoAdmin(access, repoId);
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
    const held =
      ReachSql.removeAccess(context.sql, repoId, accountId) !== undefined;
    ReachToldOps.queue(access, repoId, { accountId, from, to: null }, now);
    const all =
      isAgentId(accountId) &&
      AccessSetSql.selectAgentAll(context.sql, accountId) !== undefined;
    // An agent is kept out (shut_out) until someone gives it a role here: "all of", its grant sent
    // again and a copy of its maker's rows still to run give it nothing back. Below one with "all
    // of", those holding "all of" are kept out too.
    const keptOut =
      isAgentId(accountId) &&
      (held || all) &&
      ReachSql.shutOut(context.sql, repoId, accountId);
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
 * `DELETE /reach/agents/:accountId/all`: "all of <owner>'s repositories" taken from an agent, and
 * from every agent below it, in the same act (one mark on every repository here). The owner, as for
 * PUT. Its own collaborator rows stay. Whether it had one.
 */
function removeAgentAll(
  access: Tenant.ContextAccess,
  accountId: number,
): boolean {
  const { context } = access;
  const caller = TenantAuth.requireOwner(access, "write");
  if (caller.id === accountId)
    refuse(403, "forbidden", "An agent never changes its own access");
  return AuditActs.byCaller(access, Date.now(), () => {
    const now = Date.now();
    const held = AccessSetSql.deleteAgentAll(context.sql, accountId);
    if (held === undefined) return false;
    if (held.creatorPath !== null)
      AccessSetOps.withdrawBelow(context, 0, held.creatorPath, null, now);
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

/**
 * `GET /reach/agents/all` (S(api, admin)): a page of the agents given "all of" this owner's repositories,
 * by account id, as each holds it now, for a backup. As the grants page: no withdrawal marks (a restore
 * makes none), so a row a live mark withdraws is left out and one a mark caps carries its cap.
 */
function agentsAll(
  access: Tenant.ContextAccess,
  after: number,
  limit: number,
): AgentsAllAnswer {
  if (!TenantAuth.isSiteAdmin(access))
    refuse(403, "forbidden", "A backup's read: a site administrator's");
  const rows = ReachSql.listAgentAll(access.context.sql, after, limit);
  const last = rows.at(-1);
  return {
    agents: rows.flatMap((r) => {
      const role = ReachSql.roleAt(r.rank);
      return role === null
        ? []
        : [{ accountId: r.accountId, role, giverRoot: r.giverRoot }];
    }),
    next: rows.length === limit && last !== undefined ? last.accountId : null,
  };
}

/**
 * `PUT /reach/restore/agents/:accountId/all` (S(api, admin)): "all of <owner>'s repositories" given back
 * from a backup, as it was held, with the giver the backup names (`giverRoot`, null: a person). It's
 * given now, at the agent's path here, as a give would stamp it; no owner is asked.
 */
async function restoreAgentAll(
  access: Tenant.ContextAccess,
  accountId: number,
  role: Role,
  root: number | null,
): Promise<AccessSetSql.AgentAllRow> {
  const { context } = access;
  if (!TenantAuth.isSiteAdmin(access))
    refuse(403, "forbidden", "A restore's write: a site administrator's");
  const home = isAgentId(accountId)
    ? await agentHomeToLearn(context, accountId)
    : null;
  if (
    !isAgentId(accountId) ||
    agentOwner(context, accountId, home) !== context.entity.tenantId
  )
    refuse(
      422,
      "not-an-agent",
      "All of an owner's repositories is given to the owner's own agents",
    );
  const path = await AccessSetOps.pathOf(context, accountId);
  if (path === null)
    return refuse(
      503,
      "path-unknown",
      "This agent's makers aren't known here yet: try again in a minute",
    );
  return AuditActs.byCaller(
    access,
    Date.now(),
    () => {
      const now = Date.now();
      if (home !== null) ReachSql.putAgentHome(context.sql, accountId, home);
      const before = AccessSetSql.selectAgentAll(context.sql, accountId);
      const row = AccessSetSql.putAgentAll(
        context.sql,
        accountId,
        role,
        path,
        now,
        root,
      );
      if (
        before !== undefined &&
        AccessSetSql.rankOf(before.role) > AccessSetSql.rankOf(role)
      )
        AccessSetOps.withdrawBelow(context, 0, path, role, now);
      ReachAskersOps.changed(context);
      ViewsOps.standingChanged(context, accountId, now);
      return row;
    },
    "restored",
  );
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
  const trimmed =
    orgOwned && ReachSql.selectMember(sql, reader.id) === undefined && !writes;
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
    if (m?.role === "owner") sources.push({ kind: "org", role: "admin" });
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

/** The person at the top of an agent's chain, where this Tenant knows its chain. */
const topOf = (sql: SqlStorage, accountId: number): number | undefined =>
  AccessSetSql.selectLineage(sql, accountId)?.chain.find(
    (id) => !isAgentId(id),
  );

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
  return {
    ...(maker === undefined ? {} : { maker }),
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

/**
 * Each agent as it acts here: at most what the person it acts for holds, as GET /reach/role has it: the
 * one at its chain's root where this Tenant knows its chain, else its owner. Trimmed, the org's roles
 * are hidden, and with them an owner's: no limits show, and no `person`. Calls: at most one, the directory's owners of the
 * agents this Tenant holds no row for.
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
  const agentOwners = await ownersHere(
    context,
    people
      .map((p) => p.accountId)
      .filter((id) => isAgentId(id) && !roots.has(id)),
  );
  return people.map((p): Person => {
    const owner = agentOwners.get(p.accountId);
    const person = roots.get(p.accountId) ?? owner?.ownerId;
    if (person === undefined) return p;
    // An organization holds no role of its own on a repository, and caps nothing: GET /reach/role holds an
    // agent only by a person in its chain (ReachSql.judgedOn), and an organization's own agent has none
    // (githost#694). Nor does its own organization, here.
    if (person === context.entity.tenantId || owner?.org === true)
      return { ...p, person };
    const rank = ReachSql.rankOn(sql, repoId, person, {
      public: true,
      direct: true,
    });
    if (rank >= ReachSql.rankOf(p.role)) return { ...p, person };
    const role = ReachSql.roleAt(rank);
    return { ...p, person, role, limitedBy: { accountId: person, role } };
  });
}

/**
 * `GET /reach/people`: who holds a role on a repository, by login, as main's people page and
 * GitHub's collaborators list have it (peopleReader says who may ask, and what they see). Each person
 * carries every source of its role, a team by slug, and an agent what the person it acts for
 * takes away (`limitedBy`). An administrator is also told which agents with "all of" are kept out. The page reads one window of
 * PEOPLE_WINDOW logins, so it may be short, even empty, with `next` to follow. Calls: at most one,
 * the directory's owners of the page's agents this Tenant holds no row for.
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
  return { people, shutOut, next, trimmed: r.trimmed };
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
 * `GET /reach/people/by-role`: a repository's people by role, highest first, and within a role
 * people before agents, each by login (Members). Without `role`, each group's first GROUP_FIRST and a
 * cursor for the rest; with it, that group alone, `limit` a page after `after`. Either way one window
 * of ROLE_WINDOW people in that order is read, so a group may come back short with `next` to follow,
 * and a role is each one's as it acts here (withLimits). People come first, so a repository's owners
 * are on the first page however many agents it has. A group's `total` is counted in the window from
 * the start, on its later pages too, so it's null past ROLE_WINDOW people rather than a read that
 * grows with them. Who may ask, and what they see: peopleReader.
 * Calls: at most one, as people().
 */
async function peopleByRole(
  access: Tenant.ContextAccess,
  q: PeopleByRoleQuery,
): Promise<PeopleByRoleAnswer> {
  const context = access.context;
  const r = peopleReader(access, q.repoId, "all");
  const after = groupKeyOf(q.after);
  const read = (from: ReachSql.GroupKey | null) =>
    ReachSql.peopleInOrder(
      r.sql,
      q.repoId,
      r.scope,
      r.members,
      from,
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
      (from === null || groupAfter(k, from)) &&
      (!cut || end === undefined || !groupAfter(k, end))
    )
      keys.set(o.accountId, k);
  }
  const ordered = [...keys.values()].sort((a, b) =>
    groupAfter(a, b) ? 1 : groupAfter(b, a) ? -1 : 0,
  );
  const { people: rows, shutOut } = peopleHere(context, r, ordered);
  const acting = await actingAsHere(context, r, rows);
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
    const page = rest.slice(0, shown);
    const last = page.at(-1);
    const lastKey = last === undefined ? undefined : keyOf.get(last.accountId);
    const next =
      rest.length > shown && lastKey !== undefined
        ? groupCursorOf(lastKey)
        : windowEnd;
    return page.length === 0 && next === null
      ? []
      : [{ role, people: page, next, total: whole ? all.length : null }];
  });
  return { groups, shutOut, trimmed: r.trimmed };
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

/**
 * The owners of agents this Tenant knows no chain for, each with whether it's an organization: from this
 * Tenant's rows where it holds the agent and its owner, else one directory read for the rest.
 */
async function ownersHere(
  context: Tenant.Context,
  agents: readonly number[],
): Promise<Map<number, AgentOwner>> {
  const owners = new Map<number, AgentOwner>();
  const asked: number[] = [];
  // Its owner as this Tenant holds it: its account's, else its home's, which is its owner's account.
  const held = new Map<number, number>();
  for (const id of agents) {
    const ownerId =
      DirectorySql.selectAccount(context.sql, id)?.ownerId ??
      ReachSql.selectAgentHome(context.sql, id);
    const kind =
      ownerId === null
        ? undefined
        : ownerId === context.entity.tenantId
          ? context.entity.kind
          : DirectorySql.selectAccount(context.sql, ownerId)?.kind;
    if (ownerId !== null && kind !== undefined)
      owners.set(id, { ownerId, org: kind === "Organization" });
    else {
      if (ownerId !== null) held.set(id, ownerId);
      asked.push(id);
    }
  }
  if (asked.length === 0) return owners;
  for (const [id, agent] of await agentsByIdsNow(context.directory, asked))
    owners.set(id, {
      ownerId: agent.ownerId,
      org: agent.ownerType === "Organization",
    });
  // One the directory doesn't answer for (made a moment ago, not copied there yet) is capped by the owner this
  // Tenant holds, as before githost#694: a list that shows a cap where there's none says too little, never too much.
  for (const [id, ownerId] of held)
    if (!owners.has(id)) owners.set(id, { ownerId, org: false });
  return owners;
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
  // The repositories listed are only those the viewer's token and grant reach (main's only()).
  const within = TenantAuth.reposWithin(access, viewer);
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

/** Most assignable ids one read answers: what the directory's assignable() names in one query. */
const MAX_ASSIGNABLE_IDS = 500;
/** Whom one held run tells at most: an event's tells are capped at as many (notify-record TELL_MAX). */
const MAX_APPROVERS = 20;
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
): ApproversAnswer {
  requireRepo(context, repoId);
  if (context.entity.deletion !== undefined) return { ids: [] };
  return {
    ids: ReachSql.administrators(
      context.sql,
      repoId,
      except,
      AGENT_IDS,
      MAX_APPROVERS,
    ),
  };
}

/**
 * `GET /reach/assignable`: who an issue or pull request here may be assigned to, as GitHub has it:
 * anyone the rule ranks write or above, and the org's members who can read it. Ids only, by id:
 * the directory names them (one query), so no login is copied here. `more` when the scan stopped
 * at MAX_ASSIGNABLE_IDS kept or MAX_ASSIGNABLE_SCANNED ranked, with candidates left. The reader must
 * see the repository (404), and gets the list only from inside the Tenant (its members see one
 * another) or where it may assign (triage or above): to anyone else it's empty, since it names the
 * org's members, and membership isn't public here.
 */
function assignable(
  access: Tenant.ContextAccess,
  repoId: number,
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
    return { ids: [], more: false };
  const ids: number[] = [];
  const write = ReachSql.rankOf("write");
  let cursor = 0;
  // Stopped at a bound: more only when a candidate is left past the last one ranked.
  const stopped = (): AssignableAnswer => ({
    ids,
    more: ReachSql.candidates(context.sql, repoId, cursor, 1).length > 0,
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
      if (ids.length === MAX_ASSIGNABLE_IDS) return stopped();
    }
    if (page.length < 100) return { ids, more: false };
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

/**
 * Refuse the owner's agent a repository unless its grant says it makes repositories (or it has no
 * grant), each of its chain may create here, and each agent of its chain is homed here. What it
 * makes joins its grant's list, and that of each agent above it, here (made), so it reaches what it
 * makes; an agent of its chain homed elsewhere couldn't be told, so it's refused, in words. Its
 * grant's version and expiry are judged as every later request's are, so a create never succeeds
 * where the read after it is refused. A refusal names who to ask.
 */
function requireMayMake(
  context: Tenant.Context,
  agent: Usage.MakingAgent,
  now: number,
): void {
  const { version, grant } = TenantAuth.heldGrant(context, agent.id);
  if (agent.grantVersion === null || agent.grantVersion < version)
    throw new HttpError({
      status: 401,
      type: "grant-stale",
      message:
        "this agent's grant has changed: fetch a fresh seal and retry once",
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
  if (grant === null) return;
  if (grant.expiresAt !== null && grant.expiresAt <= now)
    throw new HttpError({
      status: 401,
      type: "grant-expired",
      message: "this agent's grant has expired: its creator makes a new agent",
    });
  if (!grant.makesRepos) {
    const who = heldLogin(context, whoMayLetMake(context, agent.chain));
    refuse(
      403,
      "forbidden",
      "This agent may not make repositories. Ask " +
        (who ?? "whoever started it") +
        " to let it make repositories (its grant's makesRepos)",
    );
  }
}

/**
 * Who can let an agent make repositories: the nearest of its chain (creator first) that's a person,
 * or an agent homed here that may make them itself (no grant, or one that says so). Its person when
 * none is: the chain always ends with one.
 */
function whoMayLetMake(
  context: Tenant.Context,
  chain: readonly number[],
): number {
  for (const id of chain) {
    if (!isAgentId(id)) return id;
    const row = ReachSql.selectGrant(context.sql, id);
    const grant = row === undefined ? undefined : storedGrant(row.limits);
    if (grant === null || grant?.makesRepos === true) return id;
  }
  return chain.at(-1) ?? context.entity.tenantId;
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
    if (home !== null) ReachSql.putAgentHome(context.sql, ask.inviteeId, home);
    underDailyLimit(context.sql, ask.repoId ?? 0, now);
    const i: InvitationCreate = withLimits(
      ask,
      ask.repoId === null
        ? { refs: null, paths: null }
        : ReachSql.limitsInForce(context.sql, ask.repoId, ask.inviteeId, now),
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
    ReachInvitedOps.queue(context, made);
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
      return { invitations: out, more: true, omitted, administers };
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
  return { invitations: out, more: false, omitted, administers };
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
  AuditActs.byCaller(access, Date.now(), () => {
    ReachSql.removeInvitation(context.sql, inviteId);
    ViewsOps.uninvited(context, row.inviteeId, inviteId, Date.now());
  });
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
          "invitations: org t" + String(orgId) + " didn't answer",
          error,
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
      ReachSql.removeInvitation(context.sql, inviteId);
      ViewsOps.uninvited(context, row.inviteeId, inviteId, now);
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

export { agentAll, agentsAll, putAgentAll, removeAgentAll, restoreAgentAll };
export type { MembersPage };
export {
  broughtEnded,
  broughtVisibility,
  putWritersBring,
  writersBring,
  endOf,
  restoreHome,
  judgedRank,
  narrowTo,
  overtaken,
  putGrant,
  retired,
  revoked,
  answersFor,
  restoreMember,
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
  teamsWhich,
  expandTeams,
  INVITATION_MS,
  MAX_INVITATIONS,
  accept,
  createTeam,
  grantOf,
  invitations,
  invite,
  nameOwner,
  people,
  peopleByRole,
  users,
  putAccess,
  putBase,
  putMember,
  putTeam,
  putTeamGrant,
  teamBySlug,
  teamGrantBySlug,
  putTeamMember,
  removeAccess,
  restoreAccess,
  restoreShutOut,
  shutOutOf,
  grants,
  restoreBase,
  mayCreate,
  made,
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
export type { BroughtEndedMessage, TeamGoneMessage };
