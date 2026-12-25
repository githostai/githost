// The tree aspect's ops: revocation and its cascade, an agent's restore, and the creator's child
// records.
//
// A retirement (POST /retire, an agent only) ends its credentials for good and runs the same saga:
// its listing (the owner frees the name, after the directory's mark), then its children move up to
// its creator a page at a time (moveChild), then the
// repositories it owns go to its owner, a Tenant page at a time.
//
// A reassign (POST /tree/children/:id/reassign) hands one of this account's agents to another of
// them: a move of the child's creator, as a retirement's, written first as a TreeMove, then carried
// out from the same saga (movePage). A suspension moves no one (githost#71).
//
// Whose budget a moved agent spends from is its own record, written as it's rechained
// (budget-money-ops.ts moveTo): money of its own goes with it, and with none it spends from its new
// maker's budget.
//
// A revoke ends the account's credentials at once (AccountOps.endAccount) and, for an agent, its
// version goes up and reaches its home Tenant (1) before the answer. What it owes the rest is
// the `tree/step` saga on this object's queue: the listing first (the owner's, for an agent; the
// directory's mark, for a person), then the children a page at a time, each child's own POST
// /revoke (which runs its own saga below it). So a subtree of any width stops in about its depth
// times one alarm hop, and no request or message makes more than a fixed number of calls.
import { failureLine } from "@githost/lib/failure-line";
import { isAgentId } from "@githost/directory/read";
import { setRevoked } from "@githost/directory/accounts";
import {
  ownedAlone,
  type OrgsWithoutOwner,
} from "@githost/directory/org-owners";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { MAX_CLAIMS_CHAIN } from "@githost/lib/claims";
import * as AuditActs from "../audit/audit-acts.ts";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsClient from "../agents/agents-client.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as AccountClient from "../account/account-client.ts";
import * as InboxClient from "@githost/repo/inbox";
import * as RepoClient from "@githost/repo/repo-client";
import * as TenantClient from "@githost/repo/tenant";
import type * as Agents from "../agents/agents.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as BudgetMoneyOps from "../budget/budget-money-ops.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import type * as Credential from "../credential/credential.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as Left from "../left/left.ts";
import * as GoalOps from "../goal/goal-ops.ts";
import * as LeftSql from "../left/left-sql.ts";
import * as PermissionOps from "../question/permission-ops.ts";
import * as OwedOps from "../session/owed-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as StopWalkOps from "../stop/stop-walk-ops.ts";
import * as BelowOps from "./below-ops.ts";
import * as BelowSql from "./below-sql.ts";
import { CHILD_MOVED_ON, REPO_GONE, logRefused } from "./step-log.ts";
import * as WaitingStartQueue from "../waiting-start/waiting-start-queue.ts";
import * as TreeSql from "./tree-sql.ts";

/** Children revoked per tree/step: with the listing's call, its cost fits any invocation's budget. */
const CASCADE_PAGE = 8;
/**
 * Children moved per tree/step, up on a retirement or by a TreeMove: each is three calls (moveChild).
 */
const MOVE_PAGE = 2;
/** Children told a new chain per tree/step: one call each. */
const RECHAIN_PAGE = 8;
/** Repositories handed back per tree/step, after the Tenant's page (1). */
const HAND_PAGE = 7;
/**
 * Open items read per tree/step from a retired agent's Inbox (1), then one Repo visit per repository
 * among them: at most this many.
 */
const WORK_PAGE = 7;
/**
 * Failed steps in a row after which a repository whose hand-back still fails is passed over, so a
 * retirement settles (about 25 minutes of backoff): its work there stays its own, which its maker is told.
 */
const WORK_GIVE_UP_AFTER = 12;
/**
 * What one tree/step may call: the listing and an agent's Inbox (2) and one page of work, whichever runs: a revoke's
 * children (CASCADE_PAGE), pending moves (4 × MOVE_PAGE), a retirement's
 * return and children (1 + 3 × MOVE_PAGE), its repositories (1 + HAND_PAGE) or its work (1 + WORK_PAGE), or children
 * told a new chain (RECHAIN_PAGE).
 */
const STEP_COST =
  2 +
  Math.max(
    CASCADE_PAGE,
    4 * MOVE_PAGE,
    1 + 3 * MOVE_PAGE,
    1 + HAND_PAGE,
    1 + WORK_PAGE,
    RECHAIN_PAGE,
  );
/** A failed step tries again after this, doubling up to the cap. */
const RETRY_BASE_MS = 2_000;
/**
 * How long after its retirement an agent's open work is read from its Inbox. A repository tells an Inbox
 * from its own queue, just after the change, so what was asked of the agent a moment before it retired isn't there yet.
 */
const WORK_AFTER_MS = 5_000;
const RETRY_CAP_MS = 5 * 60_000;

/** A restored agent's new token, shown once. */
const RESTORED_TOKEN: Credential.TokenCreateBody = {
  name: "restored",
  full: true,
  permissions: {},
  repositories: "all",
  refs: null,
  paths: null,
  agentsOrg: null,
  // An agent's: until it's revoked, or the token that restores it ends.
  expires: { kind: "default" },
};

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/** The service claim's account it acts for, when auth signed it for `purpose`; else undefined. */
function actingFor(
  access: Account.ContextAccess,
  purpose: string,
): number | undefined {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.purpose !== purpose ||
    caller.opened.claims.acting.kind !== "for"
  )
    return undefined;
  return caller.opened.claims.acting.id;
}

/** Whether the caller is the account that made this agent, passing its own revoke down. */
const isCascade = (access: Account.ContextAccess): boolean =>
  actingFor(access, "cascade") !== undefined ||
  actingFor(access, "cascade-admin") !== undefined;

/**
 * Who may revoke this account: an agent's person owner, an owner of its organization (its Tenant,
 * 1), or a site administrator (asked of their own Account, 1), each asked only when nothing nearer
 * settles it; or, in a cascade, auth acting for the
 * agent's creator. Never a session's principal: a revoke outlasts it. An organization's owner may
 * also use their token that manages its agents, for an agent in its reach: the cascade then takes
 * the agents it made whatever their roles, since a revoke that left them running would contain
 * nothing, and an owner restores what it stopped. True when it's a site administrator's rank:
 * admitted as one, or a cascade from an account one revoked ("cascade-admin"). Nothing is awaited
 * after the reach check, so the caller's writes meet what it judged.
 */
async function requireRevoker(access: Account.ContextAccess): Promise<boolean> {
  const { entity, sql } = access.context;
  // Its organization deleted (deletion-ops.ts): the organization's own walk, for its own agents.
  const org = actingFor(access, ORG_DELETED);
  if (org !== undefined) {
    if (entity.type === "Bot" && entity.ownerId === org) return false;
    throw forbidden("An organization's deletion revokes only its own agents");
  }
  const owner = actingFor(access, "cascade");
  const admin = actingFor(access, "cascade-admin");
  const parent = owner ?? admin;
  if (parent !== undefined) {
    const tree = AgentsSql.selectTree(sql, entity.accountId);
    if (entity.type === "Bot" && tree?.creatorId === parent)
      return admin !== undefined;
    throw forbidden("A cascade revokes only the agents its account made");
  }
  AccountOps.requireNotSession(access);
  if (entity.type === "Bot") {
    const within = AccountOps.agentsTokenOf(access, entity.ownerId);
    if (within !== undefined) {
      if (!(await AccountOps.isOrgOwner(access)))
        throw forbidden("Only an owner of the organization manages its agents");
      await AgentsOps.requireInReach(access, within);
      return false;
    }
  }
  AccountOps.requireFullCredential(access);
  if (AccountOps.isPersonOwner(access)) return false;
  if (await AccountOps.isOrgOwner(access)) return false;
  if (await AccountOps.letInAsAdmin(access)) return true;
  throw forbidden(
    "Only an agent's owner or a site administrator revokes an account",
  );
}

/** Queue the saga's next step unless one is queued; in the caller's transaction. */
function queueStep(context: Account.Context, scheduled: number): void {
  const state = TreeSql.selectState(context.sql);
  if (state.queued) return;
  TreeSql.setQueued(context.sql, true, state.attempt);
  QueueSql.enqueue(
    context.sql,
    { type: "tree/step" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled },
  );
}

/**
 * POST /revoke: this account's credentials end, it stays revoked until a restore, and everything
 * below it follows (the tree/step saga). An agent's session is stopped on its runner, from its own
 * queue; its token ended here, so what it hadn't pushed stays in its folder there. Its home is told
 * it was revoked, which also cuts off what a retired one was left to finish. Repeating it changes
 * nothing but makes sure the saga runs. An organization is refused (422 `organization`): the saga
 * follows who made each agent, and an organization makes none. `above`: the act a cascade says it's part of.
 */
async function revoke(
  access: Account.ContextAccess,
  now: number,
  above: Audit.Cause | null = null,
  withOrg = false,
): Promise<Agents.Revoked> {
  const admin = await requireRevoker(access);
  const { context } = access;
  if (context.entity.type === "Organization")
    throw new HttpError({
      status: 422,
      type: "organization",
      message:
        "An organization can't be revoked. Revoke its agents, or a person's account.",
    });
  const already = context.entity.revokedAt;
  const revokedAt = already ?? now;
  const params: AuditActs.ActParams = isCascade(access)
    ? // Part of the act that began it, by whoever that was, and never by the account in between.
      {
        actor: {
          by: above?.by ?? (admin ? null : AuditActs.actorOf(access).by),
          through: above?.through ?? null,
          login: null,
        },
        now,
        admin,
        act: above?.act,
        reason: above?.reason,
      }
    : { actor: AuditActs.actorOf(access), now, admin };
  const bumped = AuditActs.act(context, params, () => {
    let bumped = false;
    // An administrator's revoke outranks an owner's, before or after it; an owner's never lowers it.
    if (admin) TreeSql.setRevokedByAdmin(context.sql, true);
    // Revoked for itself now, not only with its organization: its home hears that it has ended.
    const onlyWithOrg = TreeSql.selectState(context.sql).revokedWithOrg;
    if (already === null) TreeSql.setRevokedWithOrg(context.sql, withOrg);
    else if (onlyWithOrg && !withOrg) {
      TreeSql.setRevokedWithOrg(context.sql, false);
      bumped = AgentsOps.bumpVersion(context, now);
    }
    if (already === null) {
      AccountOps.endAccountIn(context, { revokedAt }, now);
      // The computers a person added to the organizations they own end there too.
      if (context.entity.type === "User")
        RunnerOps.adderGoneLater(context, revokedAt);
      if (context.entity.type === "Bot") {
        SessionOps.stopEnded(context, enderOf(access), now);
        WaitingStartQueue.end(context, null, Date.now());
        // With no session open, only this look ends what it asked, and takes it out of its person's Inbox (githost#841).
        PermissionOps.stopMoved(context, now);
        // Nobody has a start of it to put right any more.
        OwedOps.lookNow(context);
        StreamOps.record(
          context,
          { type: "account/revoked", accountId: context.entity.accountId },
          now,
        );
      }
      // An agent's seals from before are refused at repo from here (grant-stale).
      bumped = AgentsOps.bumpVersion(context, now);
      TreeSql.markListed(context.sql, now);
    }
    // The organization's walk reaches every agent of it by itself, those this one made among them.
    if (!withOrg)
      TreeSql.startCascade(
        context.sql,
        now,
        AuditSql.currentCause(context.sql),
      );
    queueStep(context, now);
    return bumped;
  });
  if (bumped) await AgentsOps.deliverStanding(access, "The agent is revoked");
  // The listing hears before this answers (1), so the owner's list read next shows it revoked;
  // tree/step tells it again after a failure.
  if (already === null) await tellListedNow(context, access.rid);
  return {
    accountId: context.entity.accountId,
    revokedAt,
    withoutOwner: await leftWithoutOwner(context),
  };
}

/**
 * The organizations a person's revoke leaves with nobody to run them (the directory 1), after their
 * mark is there, so of two owners revoked at once at least one answer says it. The revoke stands
 * whatever this finds: a read that fails says only that the answer isn't complete.
 */
async function leftWithoutOwner(
  context: Account.Context,
): Promise<OrgsWithoutOwner | null> {
  const { entity } = context;
  if (entity.type !== "User") return null;
  try {
    return await ownedAlone(context.directory, entity.accountId);
  } catch (error) {
    console.error(
      failureLine(
        `revoke: the organizations left ${String(entity.accountId)}`,
        error,
      ),
    );
    return { organizations: [], more: false, complete: false };
  }
}

/**
 * Tell the listing of this account's mark now, from the request that set it, rather than only from
 * its queue (tellListing: 1 for an account not retired). A retired one's listing also tells its Inbox
 * (2), so it's left to tree/step, as is a failure, which tree/step still owes.
 */
async function tellListedNow(
  context: Account.Context,
  rid: string,
): Promise<void> {
  const state = TreeSql.selectState(context.sql);
  if (!state.listedDirty || context.entity.retiredAt !== null) return;
  if (await tellListing(context, state.markAt, rid))
    TreeSql.clearListed(context.sql, state.markAt);
}

/** Who ends this account: the caller, or in a cascade the agent that made this one, by its id. */
function enderOf(access: Account.ContextAccess): {
  readonly id: number | undefined;
  readonly login: string | undefined;
} {
  const principal = AccountOps.principalOf(access);
  return {
    id:
      principal?.id ??
      actingFor(access, "cascade") ??
      actingFor(access, "cascade-admin"),
    login: principal?.login,
  };
}

/**
 * Who may restore an agent: who may revoke it, its person owner, an owner of its organization (its
 * Tenant, 1) or a site administrator (their own Account, 1), each asked only when nothing nearer
 * settles it. Not its chain: a restore undoes a revocation and hands back a new full token, so a
 * creator could otherwise undo its owner's revocation and hold the agent again. Never a session's
 * principal, nor a fine-grained token, which a full token outranks. A site administrator's revocation
 * only one undoes (403 outranked), as main.
 */
async function requireRestorer(access: Account.ContextAccess): Promise<void> {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  if (TreeSql.selectState(access.context.sql).revokedByAdmin) {
    if (await AccountOps.letInAsAdmin(access)) return;
    throw outranked();
  }
  if (AccountOps.isPersonOwner(access)) return;
  if (await AccountOps.isOrgOwner(access)) return;
  if (await AccountOps.letInAsAdmin(access)) return;
  throw forbidden("Only an agent's owner or a site administrator restores it");
}

const outranked = (): HttpError =>
  new HttpError({
    status: 403,
    type: "outranked",
    message:
      "A site administrator revoked this agent: only a site administrator restores it",
  });

/** The agent is revoked, and not retired: 409 or 422 otherwise. */
function requireRevoked(entity: Account.Val): void {
  if (entity.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "retired",
      message: "A retired agent stays retired",
    });
  if (entity.revokedAt === null)
    throw new HttpError({
      status: 409,
      type: "not-revoked",
      message: "This agent isn't revoked",
    });
}

/**
 * POST /restore: a revoked agent, that agent only, live again, with a new token shown once to whoever makes
 * its tokens; a site administrator restores it without one (AccountOps.requireTokenMaker). Its old
 * credentials stay ended; the agents below it stay revoked (each is restored on its own). A retired
 * agent stays retired. Its owner's listing is told by the saga; its version goes up and
 * reaches its home Tenant (1) before the answer, as any change to what its seals may do.
 */
async function restore(
  access: Account.ContextAccess,
  now: number,
): Promise<Agents.Restored> {
  const { context } = access;
  const agent = context.entity;
  if (agent.type !== "Bot")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Only an agent is restored; a person is restored by rotating",
    });
  const { revokedByAdmin } = TreeSql.selectState(context.sql);
  await requireRestorer(access);
  const givesToken =
    AccountOps.isPersonOwner(access) || (await AccountOps.isOrgOwner(access));
  requireRevoked(context.entity);
  // It takes a place among its owner's agents again. An administrator who isn't its owner may go over, as in making one.
  if (givesToken)
    await AgentsClient.requireRoomBack(
      {
        AccountDomain: context.env.AccountDomain,
        token: await signService({
          keys: context.env.SERVICE_KEYS,
          purpose: "tree",
          aud: ["auth"],
          acting: { for: agent.accountId },
          rid: access.rid,
        }),
      },
      { accountId: agent.ownerId },
    );
  // Under the token that restores it (their Account, 1), when it's about to be given the agent's.
  const principal = AccountOps.principalOf(access);
  const tokenId = AgentsOps.tokenUsed(access);
  const end =
    givesToken && principal?.kind === "user" && tokenId !== null
      ? await AgentsOps.recordTokenAgent(
          access,
          principal.id,
          tokenId,
          agent.accountId,
        )
      : null;
  const actor = AuditActs.actorOf(access);
  const bumped = AuditActs.act(context, { actor, now }, () => {
    // Again, in the stretch that writes: a retirement or an administrator's revoke may have landed
    // while this waited.
    requireRevoked(context.entity);
    if (!revokedByAdmin && TreeSql.selectState(context.sql).revokedByAdmin)
      throw outranked();
    context.entity = AccountOps.recordEnd(
      context,
      AccountSql.update(context.sql, {
        accountId: agent.accountId,
        revokedAt: null,
      }),
    );
    TreeSql.setRevokedByAdmin(context.sql, false);
    TreeSql.setRevokedWithOrg(context.sql, false);
    TreeSql.markListed(context.sql, now);
    queueStep(context, now);
    return AgentsOps.bumpVersion(context, now);
  });
  const token = givesToken
    ? await CredentialOps.createToken(
        context,
        RESTORED_TOKEN,
        now,
        CredentialOps.giverOf(access, end),
        false,
      )
    : null;
  // With a token to show, which nobody could ask for again, a home that didn't take it isn't an error: the queue tells it.
  if (bumped)
    await AgentsOps.deliverStanding(access, "The agent is restored").catch(
      (error: unknown) => {
        if (token === null) throw error;
        console.error(failureLine("restore: its home hasn't heard", error));
      },
    );
  return { agent: { ...AgentsOps.selfKey(agent), revoked: false }, token };
}

/** The service purpose an organization's deletion walk calls its agents with (deletion-ops.ts). */
const ORG_DELETED = "org-deleted";

/** The organization auth calls for, for `purpose`, when it's this agent's own; 403 otherwise. */
function orgCalling(access: Account.ContextAccess, purpose: string): number {
  const { entity } = access.context;
  const org = actingFor(access, purpose);
  if (org === undefined || entity.type !== "Bot" || entity.ownerId !== org)
    throw forbidden("An organization's deletion reaches only its own agents");
  return org;
}

const orgDeleting = (access: Account.ContextAccess): number =>
  orgCalling(access, ORG_DELETED);

/** Its listing is owed this account's mark as it is now, from its queue. In the caller's transaction. */
function queueListed(context: Account.Context, now: number): void {
  TreeSql.markListed(context.sql, now);
  queueStep(context, now);
}

/**
 * PUT /org-deleted, at an organization's agent, from its deletion walk: the agent is stopped as its
 * owner stops it, so nothing starts it until someone does, and revoked as POST /revoke revokes it (its
 * session stopped, its tokens ended). Its home is told only that it's stopped, so a restore finds its roles and
 * keys there as they were (AgentsOps.isEnded). Whether the deletion revoked it, from its `at` on: false for one
 * revoked before, or retired, which a restore leaves as it was. Repeating it changes nothing.
 */
async function revokeForOrg(
  access: Account.ContextAccess,
  deleted: { readonly org: string; readonly at: number },
  now: number,
): Promise<{ readonly revoked: boolean }> {
  const org = orgDeleting(access);
  const { context } = access;
  if (context.entity.retiredAt !== null) return { revoked: false };
  const was = context.entity.revokedAt;
  // By an earlier deletion, whose restore hasn't reached this agent.
  const withOrg = TreeSql.selectState(context.sql).revokedWithOrg;
  const orgLogin = deleted.org;
  AuditActs.act(context, { actor: AuditActs.actorOf(access), now }, () =>
    StopOps.putStop(
      context,
      { id: org, login: orgLogin, rank: "owner" },
      ORG_DELETED_WHY,
      now,
    ),
  );
  // Never before the deletion by this object's clock: asked again after an answer that was lost, it
  // still says the deletion took it.
  await revoke(access, Math.max(now, deleted.at), null, true);
  return { revoked: was === null || was >= deleted.at || withOrg };
}

/** Why a deleted organization's agents stand stopped: what the agent and its page are told. */
const ORG_DELETED_WHY = "its organization was deleted";

/** Why agents an owner stopped together stand stopped: what the agent and its page are told. */
const ORG_STOPPED_WHY = "an owner stopped every working agent of it";

/**
 * PUT /org-stopped, at an organization's agent, from the walk an owner's "stop its working agents"
 * starts: with a session open, it's stopped as its owner's Stop stops it, its runner told from its queue
 * (session/stop) to push its work; without one, nothing. Repeating it changes nothing.
 */
async function stopForOrg(
  access: Account.ContextAccess,
  org: { readonly org: string },
  now: number,
): Promise<void> {
  const by = { id: orgDeleting(access), login: org.org };
  const { context } = access;
  const { entity } = context;
  if (entity.retiredAt !== null || entity.revokedAt !== null) return;
  if (SessionSql.selectOpen(context.sql, entity.accountId) === undefined)
    return;
  const bumped = AuditActs.act(
    context,
    { actor: AuditActs.actorOf(access), now },
    () => {
      const stopped = StopOps.putStop(
        context,
        { ...by, rank: "owner" },
        ORG_STOPPED_WHY,
        now,
      );
      SessionOps.stopEnded(context, by, now);
      return stopped && AgentsOps.bumpVersion(context, now);
    },
  );
  if (bumped) await AgentsOps.deliverStanding(access, "The agent is stopped");
}

/**
 * DELETE /org-deleted, at an organization's agent, from its restore's walk: revoked by the deletion,
 * it's un-revoked as POST /restore does, with no new token (its old ones stay ended, so one that leaked
 * meanwhile doesn't come back), and its stop stands, so it waits for someone to start it. One a site
 * administrator revoked meanwhile stays revoked. Where the deletion never heard that it revoked this one
 * (not `sure`), only what this agent kept of it says so. Repeating it changes nothing.
 */
async function restoreForOrg(
  access: Account.ContextAccess,
  sure: boolean,
  now: number,
): Promise<void> {
  orgDeleting(access);
  const { context } = access;
  const agent = context.entity;
  if (agent.revokedAt === null || agent.retiredAt !== null) return;
  const state = TreeSql.selectState(context.sql);
  if (state.revokedByAdmin || (!sure && !state.revokedWithOrg)) return;
  const bumped = AuditActs.act(
    context,
    { actor: AuditActs.actorOf(access), now },
    () => {
      context.entity = AccountOps.recordEnd(
        context,
        AccountSql.update(context.sql, {
          accountId: agent.accountId,
          revokedAt: null,
        }),
      );
      TreeSql.setRevokedWithOrg(context.sql, false);
      TreeSql.markListed(context.sql, now);
      queueStep(context, now);
      return AgentsOps.bumpVersion(context, now);
    },
  );
  if (bumped) await AgentsOps.deliverStanding(access, "The agent is restored");
  await tellListedNow(context, access.rid);
}

/**
 * Who may retire an agent: its person owner, an account in its chain (its creator first), an owner
 * of its organization (its Tenant, 1) or a site administrator (their own Account, 1), each asked
 * only when nothing nearer settles it; never a peer agent outside its chain (githost#530). A session's
 * principal may: retiring ends things and mints nothing that outlasts the session, and an agent
 * retiring the helpers it made is the usual case.
 */
async function requireRetirer(access: Account.ContextAccess): Promise<void> {
  AccountOps.requireFullCredential(access);
  if (AccountOps.isPersonOwner(access)) return;
  const chain =
    AgentsSql.selectTree(access.context.sql, access.context.entity.accountId)
      ?.chain ?? [];
  if (await AccountOps.isChainMember(access, chain)) return;
  if (await AccountOps.isOrgOwner(access)) return;
  if (await AccountOps.letInAsAdmin(access)) return;
  throw forbidden(
    "Only an agent's owner, its chain or a site administrator retires it",
  );
}

/**
 * POST /retire: the agent ends for good. Its credentials end at once and its version goes up,
 * reaching its home Tenant (1) before the answer; the tree/step saga then frees its name, moves its
 * children up to its creator and hands its repositories to its owner. Its session is stopped on its
 * runner, from its own queue, and until that ends its session token may save its work and nothing else
 * (StopOps.putRetired). Repeating it changes nothing but makes sure the saga runs.
 */
async function retire(
  access: Account.ContextAccess,
  now: number,
): Promise<{ readonly already: boolean }> {
  const { context } = access;
  if (context.entity.type !== "Bot")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Only an agent is retired",
    });
  await requireRetirer(access);
  const already = context.entity.retiredAt;
  const retiredAt = already ?? now;
  const actor = AuditActs.actorOf(access);
  const bumped = AuditActs.act(context, { actor, now }, () => {
    let bumped = false;
    if (already === null) {
      AccountOps.endAccountIn(context, { retiredAt }, now);
      const by = AccountOps.principalOf(access);
      if (by !== undefined) TreeSql.setRetiredBy(context.sql, by);
      const ender = enderOf(access);
      // Its open session is retired on its runner, which reclaims its folder after; with none open,
      // its last session's runner is told to reclaim it, and may still have its work to save.
      // So are the machines it left before, which have a folder of its each (githost#780).
      const stops = SessionOps.stopEnded(context, ender, now);
      WaitingStartQueue.end(context, null, Date.now());
      // As for a revoke: with no session open, only this look ends what it asked.
      PermissionOps.stopMoved(context, now);
      const saves = SessionOps.reclaimFolders(context, ender, now);
      if ((stops || saves) && by !== undefined)
        StopOps.putRetired(context, by, now);
      // Nobody has anything to put right about it any more.
      OwedOps.lookNow(context);
      // Its home stops listing it as its maker's. What its session may still save is judged by its
      // seal's chain, not by that list.
      StreamOps.record(
        context,
        {
          type: "account/retired",
          accountId: context.entity.accountId,
          by: by?.id ?? null,
        },
        now,
      );
      bumped = AgentsOps.bumpVersion(context, now);
      BudgetMoneyOps.close(context, by?.id ?? null, now);
      BudgetOps.settleAsk(context);
      GoalOps.retired(context, now);
      TreeSql.markListed(context.sql, now);
      // Once, with the retirement: a repeat would hand back, and tell its maker, again.
      TreeSql.startRetire(context.sql);
    }
    queueStep(context, now);
    return bumped;
  });
  if (bumped) await AgentsOps.deliverStanding(access, "The agent is retired");
  return { already: already !== null };
}

/** A move's audit entry at the child (@githost/lib/audit), under the act in force: its creator, by id. */
function auditMove(context: Account.Context, from: number, to: number): void {
  const agent = context.entity.accountId;
  AuditSql.entry(context.sql, {
    what: "creator",
    who: { kind: "account", id: agent },
    on: { kind: "agent", id: agent },
    before: { creator: from },
    after: { creator: to },
  });
}

/**
 * POST /tree/rechain, at a child: its creator (auth acting for it) retired or handed it on
 * (`move`), and the child moves to `to` with `chain`. Applied only while its creator is still
 * the caller; a repeat, once it's moved, changes nothing. Its owner's list learns the new creator from
 * the child's own saga. A `move` is written to its audit log in the same transaction, as part of the
 * act that moved it (the reassign's, begun at its creator, which sent it). Moving up
 * to a person, it first asks whether the budget it spends from has a limit (1 call, and 1 for each
 * it's passed on to), since it never goes on without one for having moved. Under another person, at work on
 * somebody's computer, it first asks whether that computer takes them (1 call, SessionOps.takesPerson).
 */
async function rechain(
  access: Account.ContextAccess,
  body: Agents.RechainBody,
  now: number,
): Promise<void> {
  const { context } = access;
  const from = actingFor(access, "tree");
  const moves = (): boolean => {
    const tree = AgentsSql.selectTree(context.sql, context.entity.accountId);
    if (from === undefined || tree === undefined)
      throw forbidden("Only auth moves an agent up its tree");
    // Moved already: `to` tells it any later chain itself, whatever the one that moved it says now.
    if (
      tree.creatorId === body.to &&
      (from !== body.to ||
        JSON.stringify(tree.chain) === JSON.stringify(body.chain))
    )
      return false;
    if (tree.creatorId !== from)
      throw forbidden("Only the agent's creator moves it up");
    return true;
  };
  if (!moves()) return;
  const limited =
    from !== body.to && !isAgentId(body.to)
      ? await BudgetMoneyOps.limitedNow(context, access.rid)
      : false;
  const there = await SessionOps.takesPerson(access, body.chain);
  // After the awaits: as its tree stands now.
  if (!moves() || from === undefined) return;
  const { move } = body;
  const before = AgentsSql.selectTree(
    context.sql,
    context.entity.accountId,
  )?.chain;
  const change = (): void => {
    AgentsSql.rechain(
      context.sql,
      context.entity.accountId,
      from,
      { creatorId: body.to, chain: body.chain },
      now,
    );
    OwedOps.makerMoved(context);
    // One above it was adopted by another person: whose Claude sign-in and computer it may use, and whose tokens it
    // goes on with, changed with that.
    if (before !== undefined) endOthersTokens(context, before, body.chain, now);
    const handed = SessionOps.handOver(
      context,
      { was: before?.at(-1), by: undefined, there },
      now,
    );
    if (before !== undefined)
      BelowOps.owe(context, before, body.chain, handed, now);
    if (from === body.to)
      BudgetMoneyOps.followChain(context, body.to, body.chain, now);
    else
      BudgetMoneyOps.moveTo(
        context,
        { creatorId: body.to, retired: move === undefined, limited },
        now,
      );
    // Its home's copy of the chain follows (queued: the move answers without waiting on it).
    StreamOps.record(
      context,
      {
        type: "account/chain",
        accountId: context.entity.accountId,
        chain: body.chain,
      },
      now,
    );
    StreamOps.scheduleDelivery(context, now, 0);
    if (move !== undefined) auditMove(context, move.from, body.to);
    TreeSql.markListed(context.sql, now);
    // Its own agents' chains follow, a page per step, and theirs from them.
    TreeSql.startRechain(context.sql);
    queueStep(context, now);
  };
  // A retirement's move writes nothing here: the retirement's own entries are at the retired agent.
  // Taken over with one above it, tokens may end, which the audit log keeps: an act of its own.
  if (move === undefined && before?.at(-1) !== body.chain.at(-1))
    AuditActs.act(
      context,
      { actor: Audit.NOBODY, now, from: { act: null, why: "adopted-above" } },
      change,
    );
  else if (move === undefined) context.storage.transactionSync(change);
  else AuditActs.following(context, now, "reassigned", change, move.cause);
  // One above it was adopted: a stop its old head's leaving put is lifted with that one's, under an
  // act of its own, since the stop's audit entry needs one. Its home hears from the delivery queued above.
  if (before !== undefined && StopOps.isCreatorLeft(context))
    AuditActs.act(
      context,
      { actor: Audit.NOBODY, now, from: { act: null, why: "adopted-above" } },
      () => {
        if (StopOps.liftCreatorLeft(context, before, body.chain)) {
          AgentsOps.bumpVersion(context, now);
          SessionOps.restop(context);
          StreamOps.scheduleDelivery(context, now, 0);
        }
      },
    );
}

/**
 * This agent's tokens that end as its chain, headed by one person, comes to be headed by another: CredentialOps.
 * endTakenOver. None where the same person heads both, as when the agent above it retires. In the act that changes it.
 */
function endOthersTokens(
  context: Account.Context,
  was: readonly number[],
  chain: readonly number[],
  now: number,
): readonly Agents.EndedToken[] {
  const person = chain.at(-1);
  return person === undefined || person === was.at(-1)
    ? []
    : CredentialOps.endTakenOver(context, person, now);
}

/** PUT /creator's body: the adopter's id, which must be the caller's. */
function parseCreator(body: unknown): Agents.CreatorBody {
  const creatorId = AccountOps.isRecord(body) ? body["creatorId"] : undefined;
  if (
    typeof creatorId !== "number" ||
    !Number.isSafeInteger(creatorId) ||
    creatorId <= 0
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "creatorId: the adopter, who is the caller",
    });
  return { creatorId };
}

const notAdopter = (): HttpError =>
  forbidden(
    "Only its owner, or an owner of the org that owns it, adopts an agent",
  );

/** The caller, on a credential that may adopt an agent: a full one, not a session's. */
function adopterOf(
  access: Account.ContextAccess,
): NonNullable<ReturnType<typeof AccountOps.principalOf>> {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  const principal = AccountOps.principalOf(access);
  if (principal === undefined) throw notAdopter();
  return principal;
}

/** Who may adopt an agent: a person, its person owner or an owner of its organization (its Tenant, 1). */
async function requireAdopter(access: Account.ContextAccess): Promise<void> {
  if (
    adopterOf(access).kind === "agent" ||
    (!AccountOps.isPersonOwner(access) &&
      !(await AccountOps.isOrgOwner(access)))
  )
    throw notAdopter();
}

/**
 * PUT /creator: a person takes an agent back as its creator (main's adopt), typically an org's
 * agent whose creator left the org: its person owner, or an owner of its organization (its Tenant,
 * 1): its chain becomes the adopter's. An agent adopts none (githost#530): one already its creator
 * asks again and nothing changes.
 * A stop its creator's leaving put is lifted with it (StopOps.liftCreatorLeft).
 * On a full credential; never a retired agent (409). The adopter records the child first (1),
 * so a revoke there always reaches it; then the agent's creator and chain become the adopter's
 * here, its owner's list and the directory hear (1) and its home on its own queue, and the old creator drops it (1, best
 * effort: once moved, a cascade from the old creator is refused here, since it's no longer the
 * creator). Its own agents' chains keep the creator they named. Money of its own goes with it; with
 * none it spends from the adopter's budget, and a person's adopting asks whether the one it spent from
 * has a limit (1, and 1 for each it's passed on to). Bound 6 for an agent.
 */
async function adopt(
  access: Account.ContextAccess,
  body: Agents.CreatorBody,
  now: number,
): Promise<Agents.Adopted> {
  const { context, rid } = access;
  const agent = context.entity;
  if (agent.type !== "Bot")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent",
    });
  const principal = adopterOf(access);
  if (body.creatorId !== principal.id)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "creatorId: an agent is adopted by the caller, for themself",
    });
  const byAgent = principal.kind === "agent";
  if (byAgent) {
    // Its creator already: asked again, nothing changes (below).
    const mine =
      AgentsSql.selectTree(context.sql, agent.accountId)?.creatorId ===
      principal.id;
    if (!mine)
      throw forbidden(
        "An agent doesn't adopt agents: its owner, or an owner of the org that owns it, does",
      );
  } else await requireAdopter(access);
  if (agent.retiredAt !== null)
    throw new HttpError({
      status: 409,
      type: "retired",
      message:
        "A retired agent can't be adopted; its agents moved up to its creator",
    });
  const tree = AgentsSql.selectTree(context.sql, agent.accountId);
  if (tree === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent",
    });
  const chain = byAgent ? [principal.id, ...principal.chain] : [principal.id];
  if (chain.length > MAX_CLAIMS_CHAIN)
    throw invalid(
      "an agent's chain is at most " +
        String(MAX_CLAIMS_CHAIN) +
        " deep (this one would be " +
        String(chain.length) +
        ")",
    );
  const adopted = (
    endedTokens: readonly Agents.EndedToken[],
  ): Agents.Adopted => ({
    accountId: agent.accountId,
    creatorId: principal.id,
    chain,
    endedTokens,
  });
  // Its creator records that it has arrived, so a stop or an end there that ran meanwhile reaches it (1).
  const arrive = async (): Promise<void> => {
    await AgentsClient.addChild(
      {
        AccountDomain: context.env.AccountDomain,
        token: await claimFor(context, "tree", "auth", principal.id, rid),
      },
      { accountId: principal.id },
      { childId: agent.accountId, tokenId: null, arrived: true },
    );
  };
  if (
    tree.creatorId === principal.id &&
    tree.chain.length === chain.length &&
    tree.chain.every((id, i) => id === chain[i])
  ) {
    // Asked again: the last try may have stopped before this, its last step (githost#858).
    if (byAgent) await arrive();
    return adopted([]);
  }
  await AgentsClient.addChild(
    {
      AccountDomain: context.env.AccountDomain,
      token: await claimFor(context, "tree", "auth", principal.id, rid),
    },
    { accountId: principal.id },
    { childId: agent.accountId, tokenId: null },
  );
  const was = tree.creatorId;
  const limited = byAgent
    ? false
    : await BudgetMoneyOps.limitedNow(context, rid);
  const there = await SessionOps.takesPerson(access, chain);
  const ended = AuditActs.byCaller(access, now, () => {
    AgentsSql.rechain(
      context.sql,
      agent.accountId,
      was,
      { creatorId: principal.id, chain },
      now,
    );
    OwedOps.makerMoved(context);
    // Its creator's leaving stopped it; it answers to its adopter now.
    if (StopOps.liftCreatorLeft(context, tree.chain, chain)) {
      AgentsOps.bumpVersion(context, now);
      SessionOps.restop(context);
    }
    const handed = SessionOps.handOver(
      context,
      { was: tree.chain.at(-1), by: enderOf(access).login, there },
      now,
    );
    const endedTokens = endOthersTokens(context, tree.chain, chain, now);
    if (was !== principal.id) {
      auditMove(context, was, principal.id);
      for (const notice of adoptedNotices(
        agent,
        AuditActs.actorOf(access).login ?? "Someone",
        tree.chain,
        chain,
        handed,
        endedTokens,
        tree.chain.at(-1) !== chain.at(-1) && TreeSql.hasChildren(context.sql),
        now,
      ))
        enqueueNotice(
          context,
          notice,
          notice.below === undefined ? now : now + BelowOps.WAIT_MS,
        );
    }
    if (was === principal.id)
      BudgetMoneyOps.followChain(context, principal.id, chain, now);
    else
      BudgetMoneyOps.moveTo(
        context,
        { creatorId: principal.id, retired: false, limited },
        now,
      );
    StreamOps.record(
      context,
      { type: "account/chain", accountId: agent.accountId, chain },
      now,
    );
    StreamOps.scheduleDelivery(context, now, 0);
    TreeSql.markListed(context.sql, now);
    TreeSql.startRechain(context.sql);
    queueStep(context, now);
    return endedTokens;
  });
  // The owner's list hears before this answers (1), and the directory through it: it says whom an agent
  // answers to, and adopting can change the person. Where that fails, it names the old one until tree/step tells it again.
  await tellListedNow(context, rid);
  if (was !== principal.id)
    try {
      await AgentsClient.dropChild(
        {
          AccountDomain: context.env.AccountDomain,
          token: await claimFor(context, "tree", "auth", was, rid),
        },
        { accountId: was },
        String(agent.accountId),
      );
    } catch (error) {
      console.error(
        failureLine(
          `adopt: the old creator kept its child record ${String(was)}`,
          error,
        ),
      );
    }
  // Its home refuses a seal verified with one of them before, from now (1); from the queue, if this doesn't reach it.
  if (ended.length > 0)
    try {
      await AgentsOps.deliverStanding(access, "The takeover is saved");
    } catch (error) {
      console.error(
        failureLine("adopt: its home hasn't heard its tokens ended", error),
      );
    }
  if (byAgent) await arrive();
  return adopted(ended);
}

/** POST /tree/children/:id/reassign's body: the agent of this account's the child is handed to. */
function parseReassign(body: unknown): Agents.ReassignBody {
  const to = AccountOps.isRecord(body) ? body["to"] : undefined;
  if (typeof to !== "number" || !Number.isSafeInteger(to) || to <= 0)
    throw invalid("to: the id of another agent this account made");
  return { to };
}

const conflict = (type: string, message: string): HttpError =>
  new HttpError({ status: 409, type, message });

/**
 * Who may hand on this account's agents: the account itself (an agent's session may: it's how a lead
 * reorganizes its reports), its person owner, or an owner of its organization (its Tenant, 1). Never
 * a fine-grained token.
 */
async function requireReassigner(access: Account.ContextAccess): Promise<void> {
  AccountOps.requireFullCredential(access);
  if (AccountOps.isSelf(access) || AccountOps.isPersonOwner(access)) return;
  if (await AccountOps.isOrgOwner(access)) return;
  throw forbidden(
    "Only an agent itself, its owner or an owner of its organization hands on the agents it made",
  );
}

/**
 * What a reassign of `childId` to `to` checks here: this account is live, both are its children and
 * not the same, the chain `childId` would head stays within MAX_CLAIMS_CHAIN, and a retired child
 * stays. The chain.
 */
function requireReassignable(
  context: Account.Context,
  childId: number,
  to: number,
): readonly number[] {
  const { sql, entity } = context;
  const self = entity.accountId;
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    throw conflict(
      "revoked",
      "This account is revoked or retired: its agents are moving on without it",
    );
  if (childId === to)
    throw invalid("to: another of your agents, not the one you hand on");
  if (!TreeSql.hasChild(sql, childId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not one of your own agents: you hand on only those you made",
    });
  if (!TreeSql.hasChild(sql, to))
    throw invalid("to: not one of your own agents");
  const chain = [to, self, ...(AgentsSql.selectTree(sql, self)?.chain ?? [])];
  if (chain.length > MAX_CLAIMS_CHAIN)
    throw invalid(
      "an agent's chain is at most " +
        String(MAX_CLAIMS_CHAIN) +
        " deep (this one would be " +
        String(chain.length) +
        ")",
    );
  return chain;
}

/** A reassign asked while `pending` moves the child: answered the same when it's this one, else 409. */
function samePending(
  pending: TreeSql.Move,
  answer: Agents.Reassigned,
): Agents.Reassigned {
  if (pending.toId === answer.to) return answer;
  throw conflict(
    "moving",
    "That agent is moving to another creator already; ask again once it has",
  );
}

/**
 * POST /tree/children/:id/reassign: this account hands `childId`, one of the agents it made, to `to`,
 * another, which then answers for it (fund, set its budget, steer, stop, revoke) and heads its chain.
 * Money of its own goes with it; with none, it spends from `to`'s budget once it arrives. Checked here, then each one's profile (2, anonymous): the child not retired, `to` live;
 * Its roles stay as they are. One transaction writes the TreeMove, and the saga carries it out (202). A
 * repeat while it's moving answers the same. Bound 3, with the standing check (1).
 */
async function reassign(
  access: Account.ContextAccess,
  childId: number,
  body: Agents.ReassignBody,
  now: number,
): Promise<Agents.Reassigned> {
  await requireReassigner(access);
  const { context } = access;
  const { sql } = context;
  const answer = { agent: childId, to: body.to };
  const pending = TreeSql.selectMove(sql, childId);
  if (pending !== undefined) return samePending(pending, answer);
  requireReassignable(context, childId, body.to);
  const anonymous = {
    AccountDomain: context.env.AccountDomain,
    token: undefined,
  };
  const [child, to] = await Promise.all([
    AccountClient.getAccount(anonymous, { accountId: childId }),
    AccountClient.getAccount(anonymous, { accountId: body.to }),
  ]);
  if (child.retiredAt !== null)
    throw conflict("retired", "That agent is retired: it answers to no one");
  if (to.revokedAt !== null || to.retiredAt !== null)
    throw conflict(
      "revoked",
      "The agent you'd hand it to is revoked or retired",
    );
  const by = AccountOps.principalOf(access)?.id ?? null;
  // The reassign's act, begun here by the caller: the child's entries for the move are part of it.
  const { caller } = access;
  const cause = Audit.causeOf(
    caller.kind === "claims" ? caller.opened.claims : undefined,
  );
  // After the awaits: judged again on the rows as they stand now.
  return context.storage.transactionSync(() => {
    const again = TreeSql.selectMove(sql, childId);
    if (again !== undefined) return samePending(again, answer);
    const chain = requireReassignable(context, childId, body.to);
    TreeSql.insertMove(sql, {
      childId,
      toId: body.to,
      chain,
      kind: "reassigned",
      byId: by,
      at: now,
      cause,
    });
    queueStep(context, now);
    return answer;
  });
}

/** POST /tree/rechain's body: the new creator, and the chain it heads. */
function parseRechain(body: unknown): Agents.RechainBody {
  const isId = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const to = AccountOps.isRecord(body) ? body["to"] : undefined;
  const chain = AccountOps.isRecord(body) ? body["chain"] : undefined;
  const list: readonly unknown[] = Array.isArray(chain) ? chain : [];
  const ids = list.filter(isId);
  if (
    !isId(to) ||
    !Array.isArray(chain) ||
    ids.length === 0 ||
    ids.length !== list.length ||
    ids[0] !== to
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "to: the new creator; chain: its ids, the new creator first",
    });
  const move = AccountOps.isRecord(body) ? body["move"] : undefined;
  if (move === undefined) return { to, chain: ids };
  const kind = AccountOps.isRecord(move) ? move["kind"] : undefined;
  const byId = AccountOps.isRecord(move) ? move["byId"] : undefined;
  const from = AccountOps.isRecord(move) ? move["from"] : undefined;
  if (kind !== "reassigned" || !(byId === null || isId(byId)) || !isId(from))
    throw invalid(
      'move: {kind: "reassigned", byId: an id or null, from: an id, cause}, or absent',
    );
  const cause = AccountOps.isRecord(move)
    ? Audit.parseCause(move["cause"])
    : null;
  return { to, chain: ids, move: { kind, byId, from, cause } };
}

/** POST /tree/below's body. */
function parseBelow(body: unknown): Agents.BelowBody {
  const to = AccountOps.isRecord(body) ? body["to"] : undefined;
  const at = AccountOps.isRecord(body) ? body["at"] : undefined;
  const login = AccountOps.isRecord(body) ? body["login"] : undefined;
  if (
    typeof to !== "number" ||
    !Number.isSafeInteger(to) ||
    to <= 0 ||
    typeof at !== "number" ||
    !Number.isSafeInteger(at) ||
    typeof login !== "string" ||
    login === ""
  )
    throw invalid("to: a person's id; login: the agent's; at: when, ms");
  return {
    to,
    login,
    at,
    stopped: Reflect.get(Object(body), "stopped") === true,
    remote: Reflect.get(Object(body), "remote") === true,
  };
}

/**
 * POST /tree/below: an agent below this one, which somebody took over, stopped. Whoever they answered to hears from
 * this one's own notice while that waits (BelowOps.WAIT_MS), else from the one this queues, with any others by then.
 */
function addBelow(
  access: Account.ContextAccess,
  body: Agents.BelowBody,
  now: number,
): void {
  const agentId = actingFor(access, "tree");
  const { context } = access;
  if (agentId === undefined)
    throw forbidden("Only auth says what stopped below an agent");
  context.storage.transactionSync(() => {
    BelowSql.put(context.sql, { ...body, agentId });
    enqueueNotice(
      context,
      { to: body.to, title: "", below: "alone", at: now },
      now + BelowOps.WAIT_MS,
    );
  });
}

/** The creator is auth acting for this account, for the tree. 403 otherwise. */
function requireTreeService(access: Account.ContextAccess): void {
  if (actingFor(access, "tree") !== access.context.entity.accountId)
    throw forbidden("Only auth records this account's children");
}

/**
 * POST /tree/children: a child this account made (with the token that made it), or that moved up. One that arrives while
 * this account is revoked is revoked by the cascade, started or moved back for it.
 */
function addChild(
  access: Account.ContextAccess,
  body: Agents.ChildBody,
  now: number,
): void {
  requireTreeService(access);
  const { context } = access;
  const { childId, tokenId, arrived } = body;
  context.storage.transactionSync(() => {
    // Rechained, so it answers to this account now: what this told it before then, it refused.
    if (arrived === true) {
      followChild(context, childId, now, true);
      return;
    }
    if (tokenId !== null)
      CredentialSql.insertTokenAgent(context.sql, tokenId, childId, now);
    recordChild(context, childId, now);
  });
}

/** Record a child here (a creator's own act, or POST /tree/children), in one transaction. */
function recordChild(
  context: Account.Context,
  childId: number,
  now: number,
): void {
  context.storage.transactionSync(() => {
    TreeSql.insertChild(context.sql, childId, now);
    followChild(context, childId, now);
  });
}

/**
 * A child here follows what this account already did: retired, it moves on up; revoked, it's revoked;
 * stopped with everyone under it, it's stopped too (StopWalkOps.childJoined). `arrived`: from another
 * maker.
 */
function followChild(
  context: Account.Context,
  childId: number,
  now: number,
  arrived = false,
): void {
  StopWalkOps.childJoined(context, childId, arrived, now);
  if (context.entity.retiredAt !== null) {
    TreeSql.rewindRetire(context.sql, childId);
    queueStep(context, now);
  }
  if (context.entity.revokedAt === null) return;
  TreeSql.startCascade(context.sql, now, null);
  TreeSql.rewindCascade(context.sql, childId);
  queueStep(context, now);
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** POST /tree/children's body. */
function parseChild(body: unknown): Agents.ChildBody {
  const isId = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { childId, tokenId, arrived } = body;
  if (!isId(childId)) throw invalid("childId: an account id");
  if (tokenId !== null && typeof tokenId !== "string")
    throw invalid("tokenId: the token that made it, or null");
  if (arrived !== undefined && arrived !== true)
    throw invalid("arrived: true, or absent");
  return { childId, tokenId, arrived };
}

/** POST /tree/making's body. */
function parseMaking(body: unknown): Agents.MakingBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { childId, budget, tokenId } = body;
  if (
    typeof childId !== "number" ||
    !Number.isSafeInteger(childId) ||
    childId <= 0
  )
    throw invalid("childId: an account id");
  if (budget !== null && !BudgetOps.isAmount(budget))
    throw invalid("budget: null or " + BudgetOps.AMOUNT);
  const { models, effort } = AgentsOps.parseLimits(body);
  if (tokenId !== null && typeof tokenId !== "string")
    throw invalid("tokenId: the token that makes it, or null");
  return {
    childId,
    models: models ?? null,
    effort: effort ?? null,
    budget,
    tokenId,
  };
}

/**
 * POST /tree/making, at the agent making another: everything the child takes from it, judged on its
 * own rows in one transaction before the child's Account exists. The maker is live and not stopped, the
 * token it's on still works, its switch is on (githost#530), and the chain has room. Then a budget for the child, if
 * one is asked, is written out of the one the maker spends from (1 call, and 1 for each it's passed on
 * to), so two creations at once can't spend the same dollar; with none, the child spends from that
 * one too. It may start agents on what's asked for, within the maker's own models and effort, or on the
 * maker's own where nothing is. What it's given to work in, its home judges as it hears of it. The child is recorded here,
 * and again once it's constructed (POST /tree/children), for a revoke that ran in between and found
 * no account. A creation tried again finds it recorded: judged again, and given nothing more.
 */
async function startMaking(
  access: Account.ContextAccess,
  body: Agents.MakingBody,
  now: number,
): Promise<Agents.Making> {
  requireTreeService(access);
  const { context } = access;
  const { sql, entity } = context;
  const { making, added } = context.storage.transactionSync(() => {
    const tree = AgentsSql.selectTree(sql, entity.accountId);
    const held = AgentsSql.selectStanding(sql, entity.accountId);
    if (entity.type !== "Bot" || tree === undefined || held === undefined)
      throw forbidden("Only an agent makes an agent here");
    if (entity.revokedAt !== null || entity.retiredAt !== null)
      throw forbidden("A revoked or retired agent makes no agents");
    // Its caller's seal may be from just before either: here is where both are known as they stand.
    if (StopOps.markOf(context) !== undefined)
      throw forbidden("A stopped agent makes no agents");
    if (
      body.tokenId !== null &&
      CredentialOps.isEnded(context, body.tokenId, now)
    )
      throw forbidden("The token it's making this with has ended");
    AgentsOps.requireMayStart(entity.login, held);
    const limits: Agents.Limits = {
      models: body.models ?? held.models,
      effort: body.effort ?? held.effort,
    };
    AgentsOps.requireLimitsWithin(entity.login, held, limits);
    const chain = [entity.accountId, ...tree.chain];
    if (chain.length > MAX_CLAIMS_CHAIN)
      throw invalid(
        "an agent's chain is at most " +
          String(MAX_CLAIMS_CHAIN) +
          " deep (this one would be " +
          String(chain.length) +
          ")",
      );
    return {
      making: { chain, ...limits },
      added: TreeSql.insertChild(sql, body.childId, now),
    };
  });
  try {
    const budgetId = await BudgetMoneyOps.shareMaking(
      access,
      body.childId,
      { amount: body.budget, again: !added },
      now,
    );
    const origin =
      body.tokenId === null
        ? null
        : CredentialOps.originOf(context, body.tokenId);
    const tokenEndsAt =
      body.tokenId === null ? null : CredentialOps.endOf(context, body.tokenId);
    return { ...making, budgetId, origin, tokenEndsAt };
  } catch (error) {
    // Refused, nothing was given: the child this recorded isn't being made.
    if (added && isFinal(error)) TreeSql.deleteChild(sql, body.childId);
    throw error;
  }
}

/** DELETE /tree/making/:id: the child wasn't made: its record goes, and its budget comes back. */
function cancelMaking(
  access: Account.ContextAccess,
  childId: number,
  now: number,
): boolean {
  requireTreeService(access);
  const { context } = access;
  return context.storage.transactionSync(() => {
    if (!TreeSql.deleteChild(context.sql, childId)) return false;
    BudgetMoneyOps.unshareMaking(context, childId, now);
    return true;
  });
}

/** DELETE /tree/children/:id: a child that moved to another creator. */
function dropChild(access: Account.ContextAccess, childId: number): boolean {
  requireTreeService(access);
  return TreeSql.deleteChild(access.context.sql, childId);
}

/** Whether a refusal answers the same however often it's asked: a 4xx, but a timeout or a throttle. */
const isFinal = (error: unknown): boolean =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

/** Its Inbox hears that it's retired; one removed with its organization is gone already. */
async function toldRetired(
  ...told: Parameters<typeof InboxClient.retired>
): Promise<void> {
  try {
    await InboxClient.retired(...told);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
  }
}

/**
 * Tell the listing this account's mark as of `at` (1): an agent's owner, or the directory's copy
 * for a person or an organization; and an agent's Inbox who it answers to, or that it's retired (1). True when it's told, or refused for good.
 */
async function tellListing(
  context: Account.Context,
  at: number,
  rid: string,
): Promise<boolean> {
  const { entity, env, sql } = context;
  const revoked = entity.revokedAt !== null;
  try {
    if (entity.type === "Bot") {
      const tree = AgentsSql.selectTree(sql, entity.accountId);
      if (tree === undefined) throw new Error("an agent without a tree row");
      const token = await signService({
        keys: env.SERVICE_KEYS,
        purpose: "tree",
        aud: ["auth"],
        acting: { for: entity.accountId },
        rid,
      });
      await AgentsClient.markAgentListed(
        { AccountDomain: env.AccountDomain, token },
        { accountId: entity.ownerId },
        {
          revoked,
          retired: entity.retiredAt !== null,
          creatorId: tree.creatorId,
          at,
        },
      );
      // Retired: its Inbox passes on what's addressed to it, to whom the directory now says.
      if (entity.retiredAt !== null)
        await toldRetired(
          {
            InboxDomain: env.InboxDomain,
            token: await signService({
              keys: env.SERVICE_KEYS,
              purpose: "retire",
              aud: ["repo"],
              acting: { for: entity.accountId },
              rid,
            }),
          },
          { accountId: entity.accountId },
          { at: entity.retiredAt },
        );
      // Its Inbox starts it for whoever it answers to, and otherwise hears who that is only when it calls (githost#835).
      // Not as it's revoked, which changes nobody above it: the agents below wait for this to be told.
      else if (!revoked)
        await InboxClient.hearChain(
          {
            InboxDomain: env.InboxDomain,
            token: await signService({
              keys: env.SERVICE_KEYS,
              purpose: "chain",
              aud: ["repo"],
              acting: { for: entity.accountId },
              rid,
            }),
          },
          { accountId: entity.accountId },
          {
            owner: entity.ownerId,
            chain: tree.chain,
            version: AgentsOps.sealVersion(context) ?? 0,
          },
        );
    } else
      await setRevoked(
        {
          reads: context.directory,
          expected: DIRECTORY_MIGRATIONS,
        },
        entity.accountId,
        revoked,
      );
    return true;
  } catch (error) {
    logRefused(`telling the listing of ${entity.accountId}`, error);
    return isFinal(error);
  }
}

/** Revoke one child, as auth acting for this account (1). True when done, or refused for good. */
async function revokeChild(
  context: Account.Context,
  childId: number,
  rid: string,
): Promise<boolean> {
  try {
    const { revokedByAdmin, cascadeCause } = TreeSql.selectState(context.sql);
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      // The rank goes down the tree: a descendant of an administrator's revoke is one too.
      purpose: revokedByAdmin ? "cascade-admin" : "cascade",
      aud: ["auth"],
      acting: { for: context.entity.accountId },
      rid,
    });
    await AgentsClient.revokeAccount(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId: childId },
      cascadeCause,
    );
    return true;
  } catch (error) {
    logRefused(`child ${childId}`, error);
    return isFinal(error);
  }
}

/** auth's claim acting for `id`, for `purpose`, to another Account or to repo. */
async function claimFor(
  context: Account.Context,
  purpose: string,
  aud: "auth" | "repo",
  id: number,
  rid: string,
): Promise<string> {
  return signService({
    keys: context.env.SERVICE_KEYS,
    purpose,
    aud: [aud],
    acting: { for: id },
    rid,
  });
}

/** One child's move from this account to another creator: where to, and the chain it heads there. */
interface ChildMove {
  readonly childId: number;
  readonly toId: number;
  readonly chain: readonly number[];
  /** Why it moves, for the child's record; absent: this account retired. */
  readonly move?: Agents.RechainMove | undefined;
}

/** The rechain a move sends the child. */
const rechainBodyOf = ({
  toId,
  chain,
  move,
}: ChildMove): Agents.RechainBody => ({
  to: toId,
  chain,
  ...(move === undefined ? {} : { move }),
});

/**
 * Move one child of this account to another creator (3): recorded there first, so it's never without
 * a parent that cascades to it; then rechained; then the creator hears it has arrived.
 * Until it's rechained it refuses what its new creator tells it, for good, so the creator tells it
 * again after. True when done, or refused for good.
 */
/**
 * Move one child: "live" when it's still working, "ended" when it's retired or revoked (or its move
 * failed for good, which nothing retries), false when it failed and is tried again.
 */
async function moveChild(
  context: Account.Context,
  move: ChildMove,
  rid: string,
): Promise<"live" | "ended" | false> {
  const { env } = context;
  const { childId, toId } = move;
  try {
    const creator = {
      AccountDomain: env.AccountDomain,
      token: await claimFor(context, "tree", "auth", toId, rid),
    };
    await AgentsClient.addChild(
      creator,
      { accountId: toId },
      { childId, tokenId: null },
    );
    const { live } = await AgentsClient.rechainAgent(
      {
        AccountDomain: env.AccountDomain,
        token: await claimFor(
          context,
          "tree",
          "auth",
          context.entity.accountId,
          rid,
        ),
      },
      { accountId: childId },
      rechainBodyOf(move),
    );
    await AgentsClient.addChild(
      creator,
      { accountId: toId },
      { childId, tokenId: null, arrived: true },
    );
    return live ? "live" : "ended";
  } catch (error) {
    logRefused(`moving child ${childId}`, error);
    return isFinal(error) ? "ended" : false;
  }
}

/** A retired agent's child moves up to its creator. */
const retireMove = (tree: AgentsSql.Tree, childId: number): ChildMove => ({
  childId,
  toId: tree.creatorId,
  chain: tree.chain,
});

/** A pending move as moveChild carries it out. */
const pendingMove = (context: Account.Context, m: TreeSql.Move): ChildMove => ({
  childId: m.childId,
  toId: m.toId,
  chain: m.chain,
  move: {
    kind: m.kind,
    byId: m.byId,
    from: context.entity.accountId,
    cause: m.cause,
  },
});

/**
 * Carry out a page of pending moves (up to MOVE_PAGE, 4 calls each): one done, or refused for good, leaves this account's children, with its TreeMove.
 * True after a failure.
 */
async function movePage(
  context: Account.Context,
  rid: string,
): Promise<boolean> {
  const { sql } = context;
  const moves = TreeSql.pageMoves(sql, MOVE_PAGE);
  const done = await Promise.all(
    moves.map(
      async (m): Promise<boolean> =>
        (await moveChild(context, pendingMove(context, m), rid)) !== false,
    ),
  );
  context.storage.transactionSync(() => {
    for (const [i, m] of moves.entries())
      if (done[i] === true) TreeSql.finishMove(sql, m.childId);
  });
  return done.includes(false);
}

/**
 * Hand one page of this agent's repositories to its owner (1 + up to HAND_PAGE): its owner's Tenant
 * lists them, and each Repo's transfer is guarded (still this agent's; the retirement's time as the
 * generation), so a repeat is a no-op. The next cursor when every one is done; undefined after a
 * failure, so the page is read again.
 */
async function handPage(
  context: Account.Context,
  ownerId: number,
  cursor: string | null,
  retiredAt: number,
  rid: string,
): Promise<
  { readonly next: string | null; readonly handed: number } | undefined
> {
  const { env, entity } = context;
  try {
    const page = await TenantClient.listRepos(
      {
        TenantDomain: env.TenantDomain,
        token: await claimFor(context, "list", "repo", entity.accountId, rid),
      },
      { tenantId: ownerId },
      {
        ownerId: entity.accountId,
        sort: "created",
        direction: "asc",
        cursor,
        limit: HAND_PAGE,
      },
    );
    const token = await claimFor(context, "retire", "repo", ownerId, rid);
    const done = await Promise.all(
      page.repos.map(async (r) => {
        try {
          await RepoClient.transfer(
            { RepoDomain: env.RepoDomain, token },
            r.repoId,
            {
              from: entity.accountId,
              to: ownerId,
              toTenant: ownerId,
              reason: "retire",
            },
          );
          return true;
        } catch (error) {
          logRefused(`handing back repo ${r.repoId}`, error, REPO_GONE);
          return isFinal(error);
        }
      }),
    );
    if (done.some((d) => !d)) return undefined;
    return { next: page.next, handed: page.repos.length };
  } catch (error) {
    logRefused(`listing repos for ${entity.accountId}`, error);
    return undefined;
  }
}

/** The person at the head of the chain, where the creator is an agent; undefined where it's them. */
const aboveMaker = (tree: AgentsSql.Tree): number | undefined =>
  tree.chain.length > 1 ? tree.chain.at(-1) : undefined;

/**
 * Hand one page of this agent's work to its creator (1 + up to WORK_PAGE): its Inbox's open work
 * names the repositories, and each Repo hands back all of the agent's work there, a bounded visit
 * that names the agent on each event; what's handed isn't found again, so a repeat hands only what's
 * left. The cursor moves past the page only when every repository on it is done (none says more,
 * or it refused for good); undefined after a failure, so the page is read again. Its creator is `to`:
 * an agent shares this agent's owner, and the timeline names a person by itself. Each Repo judges the
 * creator's own role there; where the creator may not be assigned (an agent with no role
 * there), the person at the head of its chain takes it, and where neither may, the agent is
 * only taken off.
 */
async function workPage(
  context: Account.Context,
  tree: AgentsSql.Tree,
  ownerId: number,
  cursor: string | null,
  attempt: number,
  rid: string,
): Promise<
  | {
      readonly done: boolean;
      readonly next: string | null;
      readonly handed: number;
      /** Of those, what its creator may not have: the person above took it, or nobody. */
      readonly above: number;
      readonly unreached: number;
      /** A repository failed every try, and was passed over: the agent's work there is still its own. */
      readonly still: boolean;
      /** A repository's hand-back failed and will be tried again, after a backoff. */
      readonly failed: boolean;
    }
  | undefined
> {
  const { env, entity } = context;
  const giveUp = attempt >= WORK_GIVE_UP_AFTER;
  try {
    const page = await InboxClient.openWork(
      {
        InboxDomain: env.InboxDomain,
        token: await claimFor(
          context,
          "involved",
          "repo",
          entity.accountId,
          rid,
        ),
      },
      { accountId: entity.accountId },
      { cursor, limit: WORK_PAGE },
    );
    const repoIds = [...new Set(page.items.map((i) => i.repoId))];
    const token = await claimFor(
      context,
      "retire",
      "repo",
      entity.accountId,
      rid,
    );
    // The chain runs creator first up to the person at its root: longer than one, the creator is an
    // agent, whose own chain is the rest. Repo judges its role there with it.
    const to = {
      accountId: tree.creatorId,
      ownerId: tree.chain.length > 1 ? ownerId : null,
      chain: tree.chain.slice(1),
    };
    const above = aboveMaker(tree);
    const retirer = TreeSql.selectRetirer(context.sql);
    const visits = await Promise.all(
      repoIds.map(async (repoId) => {
        try {
          const answer = await RepoClient.handBack(
            { RepoDomain: env.RepoDomain, token },
            repoId,
            {
              agentId: entity.accountId,
              ownerId,
              to,
              ...(above === undefined ? {} : { above }),
              ...(retirer === undefined ? {} : { by: retirer }),
            },
          );
          return {
            done: !answer.more,
            handed: answer.handed,
            above: answer.above,
            unreached: answer.unreached,
            still: false,
            failed: false,
          };
        } catch (error) {
          logRefused(`handing back work in r${repoId}`, error, REPO_GONE);
          if (isFinal(error))
            return {
              done: true,
              handed: 0,
              above: 0,
              unreached: 0,
              still: false,
              failed: false,
            };
          if (giveUp) {
            console.error(
              "tree/step: gave up handing back work in",
              "r" + String(repoId),
              "after",
              attempt,
              "failed steps",
            );
            return {
              done: true,
              handed: 0,
              above: 0,
              unreached: 0,
              still: true,
              failed: false,
            };
          }
          return {
            done: false,
            handed: 0,
            above: 0,
            unreached: 0,
            still: false,
            failed: true,
          };
        }
      }),
    );
    return {
      done: visits.every((v) => v.done),
      next: page.next,
      handed: visits.reduce((n, v) => n + v.handed, 0),
      above: visits.reduce((n, v) => n + v.above, 0),
      unreached: visits.reduce((n, v) => n + v.unreached, 0),
      still: visits.some((v) => v.still),
      failed: visits.some((v) => v.failed),
    };
  } catch (error) {
    logRefused(`reading open work of ${entity.accountId}`, error);
    return undefined;
  }
}

const plural = (n: number, one: string, many: string): string =>
  String(n) + " " + (n === 1 ? one : many);

/**
 * What a retired agent's creator is told once all it left is theirs. It names no repository: they
 * may not read it. `handed`: some of it is theirs to do now; with none, it's only information.
 */
function retiredNews(
  login: string,
  { workHanded, moved }: Pick<TreeSql.State, "workHanded" | "moved">,
  { above, unreached, still }: ReturnType<typeof TreeSql.selectElsewhere>,
): {
  readonly title: string;
  readonly handed: boolean;
  /** Something came of it that wants somebody's eye, whoever retired it. */
  readonly left: boolean;
} {
  const given = workHanded - above - unreached;
  const parts = [
    ...(given === 0
      ? []
      : [plural(given, "open item was", "open items were") + " handed to you"]),
    ...(above === 0
      ? []
      : [
          above === 1
            ? "1 item in a repository you can't reach went to the person above you"
            : String(above) +
              " items in repositories you can't reach went to the person above you",
        ]),
    ...(unreached === 0
      ? []
      : [
          unreached === 1
            ? "1 item couldn't be handed to anyone, so nobody is on it now"
            : String(unreached) +
              " items couldn't be handed to anyone, so nobody is on them now",
        ]),
    ...(moved === 0
      ? []
      : [
          plural(moved, "agent it made reports", "agents it made report") +
            " to you now",
        ]),
  ];
  return {
    title:
      login +
      " was retired" +
      (parts.length === 0 ? "" : ": " + parts.join("; ")),
    handed: given > 0,
    left: given > 0 || unreached > 0 || still,
  };
}

/**
 * How a person hears that an agent of theirs was retired, when it left them nothing to do (githost#821): not at
 * all when they retired it themselves, and as read already when an agent of theirs did. Undefined: as news.
 */
function retiredHeard(
  context: Account.Context,
  tree: AgentsSql.Tree,
): "unsaid" | "read" | undefined {
  const by = TreeSql.selectRetirer(context.sql);
  if (by === undefined || isAgentId(tree.creatorId)) return undefined;
  if (by.accountId === tree.creatorId) return "unsaid";
  return isAgentId(by.accountId) && by.ownerId === tree.creatorId
    ? "read"
    : undefined;
}

/**
 * The open issues and pull requests that involve the reader, latest first: what was just handed to
 * them leads it. Not those items alone: only how many there were is counted.
 */
const OPEN_WORK = "/search?type=issues&q=is%3Aopen";

/** `title`, a retirement's line, and that some of the agent's work couldn't be handed on. */
const withStill = (title: string, login: string): string =>
  title +
  (title === login + " was retired" ? ", but githost" : ". githost") +
  " couldn't hand over all of its open issues and pull requests. Some are still assigned to " +
  login +
  ". Assign them to somebody else";

/**
 * The open issues and pull requests still assigned to a retired agent, of those the reader may see. The
 * search finds what involves its reader unless it says who else: `involves:` does.
 */
const stillAssigned = (login: string): string =>
  "/search?type=issues&q=" +
  encodeURIComponent("is:open assignee:" + login + " involves:" + login);

/** One line to someone whose agent this was (tree/notice): what a retirement left them, or who adopted it. */
interface TreeNotice {
  readonly to: number;
  /** Its event, so a second sending changes nothing; absent, the retirement's. */
  readonly event?: string | undefined;
  readonly title: string;
  /** Open items came to them. Absent for an adoption, which hands over none: told as information. */
  readonly handed?: boolean | undefined;
  /** It arrives read: no news to them, kept for whoever looks back. */
  readonly read?: boolean | undefined;
  /** Some of its open items are still its own: the line opens those, before any that came to them. */
  readonly still?: boolean | undefined;
  /** It says how many files the agent left in no repository, too: the retirement's line to its maker. */
  readonly files?: boolean | undefined;
  /**
   * It says which agents below stopped with it, too: a takeover's line to whoever headed them all. `alone`: it says
   * nothing else, and isn't sent when they've been told of already.
   */
  readonly below?: "too" | "alone" | undefined;
  /** With `too`: what comes after those below. */
  readonly after?: string | undefined;
  readonly at: number;
  /** Failures before it. */
  readonly attempt?: number | undefined;
}

/**
 * What an adoption by `by`, who heads `chain` now, tells whoever the agent answered to: its maker, and
 * the person at the top of the chain it had. Someone no longer above it reads no more of it, and it
 * says so.
 */
function adoptedNotices(
  agent: { readonly accountId: number; readonly login: string },
  by: string,
  was: readonly number[],
  chain: readonly number[],
  /** What came of the session it had (SessionOps.handOver). */
  { loginOf, stopped, stoppedOn }: SessionOps.HandedOver,
  /** Its tokens that ended with it (endOthersTokens). */
  endedTokens: readonly Agents.EndedToken[],
  /** It made agents, whose tokens end too. */
  below: boolean,
  now: number,
): TreeNotice[] {
  const told = new Set(
    [was.at(0), was.at(-1)].filter(
      (id): id is number => id !== undefined && id !== chain[0],
    ),
  );
  const { login } = agent;
  const said = (lines: readonly (string | undefined)[]): string =>
    lines.filter((line) => line !== undefined).join(". ");
  return [...told].map((to) => {
    // What stopped comes first: it's what they may have to do something about.
    const first = said([
      `${by} took over ${login}`,
      stopped && stoppedOn === undefined
        ? `${login} was at work, so githost stopped ${login}`
        : undefined,
      stoppedOn === undefined ? undefined : stoppedWords(login, by, stoppedOn),
      to === loginOf
        ? `Remote Control is off for ${login}, so ${login} doesn't run on your Claude sign-in anymore`
        : undefined,
    ]);
    const rest = said([
      tokensEndedWords(login, by, endedTokens, below),
      `${login} answers to ${by} now, and ` +
        (chain.includes(to)
          ? "you're still above it"
          : `you can't read ${login}'s conversations anymore`),
    ]);
    return {
      to,
      event: "adopted:" + String(agent.accountId) + ":" + String(now),
      at: now,
      // Those below answered to that person, and not to an agent that made it.
      ...(below && to === was.at(-1)
        ? { title: first, below: "too" as const, after: rest }
        : { title: said([first, rest]) }),
    };
  });
}

/** Where an agent somebody took over was stopped, as whoever it answered to is told. */
function stoppedWords(
  login: string,
  by: string,
  { name, why }: NonNullable<SessionOps.HandedOver["stoppedOn"]>,
): string {
  const at = name ?? "a computer";
  if (why === "window")
    return `${login}'s session in Claude Code on ${at} has ended`;
  const refused =
    why === "not-theirs" ? `, which ${by} can't start agents on` : "";
  return `${login} was at work on ${at}${refused}, so githost stopped ${login} there. Anything ${login} hadn't pushed is being saved to githost, on a branch named ended/${login}/…, and ${login}'s folder is still on that computer`;
}

/** How many tokens a notice names. */
const TOKENS_NAMED = 3;

/** The tokens that ended with a takeover, by name. Those of the agents below end as their chains follow. */
function tokensEndedWords(
  login: string,
  by: string,
  ended: readonly Agents.EndedToken[],
  below: boolean,
): string | undefined {
  if (ended.length === 0)
    return below
      ? `Any token of the agents below ${login} that ${by} didn't make ends too`
      : undefined;
  const names = ended.slice(0, TOKENS_NAMED).map(({ name }) => name);
  const more = ended.length - names.length;
  const list = new Intl.ListFormat("en").format(
    more === 0 ? names : [...names, String(more) + " more"],
  );
  return (
    (ended.length === 1
      ? `This token of ${login}'s has ended: ${list}`
      : `These tokens of ${login}'s have ended: ${list}`) +
    (below
      ? `, and so has any token of the agents below ${login} that ${by} didn't make`
      : "")
  );
}

/** Call inside the transaction that did what it tells. */
function enqueueNotice(
  context: Account.Context,
  notice: TreeNotice,
  scheduled = notice.at,
  failing?: true,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: "tree/notice", ...notice },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled, failing },
  );
}

/** Its machine is usually done within seconds of a retirement: how long the line waits to say what it kept, and how often it looks. */
const KEPT_WAIT_MS = 2 * 60_000;
const KEPT_LOOK_MS = 10_000;

/** Whether githost's own machine has yet to say what of a retired agent's it couldn't save. */
function isKeeping(context: Account.Context): boolean {
  const { accountId } = context.entity;
  return (
    SessionSql.selectLive(context.sql, accountId)?.place === "githost" ||
    SessionSql.isSaving(context.sql, accountId)
  );
}

/**
 * The retirement's line with the files its agent left in no repository, which its page lists (left-ops.ts). A person
 * who hears of unsaved work in a repository hears of these in that line.
 */
function withFilesLeft(
  context: Account.Context,
  notice: TreeNotice,
): { readonly title: string; readonly url: string | undefined } {
  const rows = LeftSql.selectAll(context.sql);
  const loose = rows.find(Left.isLoose);
  if (
    loose === undefined ||
    (rows.length > 1 && !isAgentId(notice.to)) ||
    context.entity.type !== "Bot"
  )
    return { title: notice.title, url: undefined };
  const files =
    loose.download === null
      ? "files"
      : plural(loose.download.files, "file", "files");
  const { login } = context.entity;
  return {
    title:
      notice.title +
      (notice.title === login + " was retired" ? ", and" : "; it") +
      " left " +
      files +
      " in no repository",
    url: "/agents/" + login + "#left",
  };
}

/**
 * Tell whoever this agent answered to, once (1), as an account notice: what its retirement left them,
 * beside the items' own lines, or that someone adopted it. A second sending changes nothing.
 */
async function tellNotice(
  context: Account.Context,
  notice: TreeNotice,
): Promise<void> {
  const { entity, env } = context;
  if (entity.type !== "Bot") return;
  const below =
    notice.below === undefined
      ? undefined
      : BelowOps.untold(context, notice.to);
  if (notice.below === "alone" && below === undefined) return;
  const event =
    notice.event ??
    (notice.below === "alone" ? below?.event : undefined) ??
    (entity.retiredAt === null
      ? undefined
      : "retired:" + String(entity.accountId) + ":" + String(entity.retiredAt));
  if (event === undefined) return;
  const isItsMakers = notice.files === true;
  const now = Date.now();
  if (
    isItsMakers &&
    now < (entity.retiredAt ?? 0) + KEPT_WAIT_MS &&
    isKeeping(context)
  ) {
    enqueueNotice(context, notice, now + KEPT_LOOK_MS);
    return;
  }
  const { title, url } = isItsMakers
    ? withFilesLeft(context, notice)
    : {
        title:
          notice.below === "alone" && below !== undefined
            ? below.alone
            : [notice.title, below?.words, notice.after]
                .filter((words) => words !== undefined)
                .join(". "),
        url: undefined,
      };
  try {
    const token = await claimFor(
      context,
      "deliver",
      "repo",
      notice.to,
      crypto.randomUUID(),
    );
    await InboxClient.deliver(
      { InboxDomain: env.InboxDomain, token },
      { accountId: notice.to },
      {
        event,
        repo: null,
        subject: {
          type: "AccountNotice",
          title: notice.still === true ? withStill(title, entity.login) : title,
          url:
            notice.still === true
              ? stillAssigned(entity.login)
              : notice.handed === true
                ? OPEN_WORK
                : (url ?? "/agents/" + entity.login),
        },
        // Work handed over is ready for them; a retirement that left them none is information.
        reason:
          notice.handed === true || notice.still === true
            ? "account"
            : "state_change",
        involved: null,
        actor: null,
        retiredMentionId: null,
        watch: null,
        state: null,
        look: false,
        ...(notice.read === true ? { quiet: true } : {}),
        admin: false,
        at: notice.at,
      },
    );
    below?.done();
  } catch (error) {
    console.error(
      failureLine(`tree/notice: telling ${String(notice.to)}`, error),
    );
    if (isFinal(error)) {
      below?.done();
      return;
    }
    const attempt = (notice.attempt ?? 0) + 1;
    enqueueNotice(
      context,
      { ...notice, attempt },
      Date.now() + Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS),
      true,
    );
  }
}

/**
 * One page of a retirement's hand-back: children first, then repositories, then its work. True after
 * a failure.
 */
async function retirePage(
  context: Account.Context,
  rid: string,
): Promise<boolean> {
  const { sql, entity } = context;
  const state = TreeSql.selectState(sql);
  if (entity.type !== "Bot" || entity.retiredAt === null) return false;
  if (state.retirePhase === "children") {
    const tree = AgentsSql.selectTree(sql, entity.accountId);
    if (tree === undefined) return false;
    const children = TreeSql.pageChildren(sql, state.retireAfter, MOVE_PAGE);
    const done = await Promise.all(
      children.map((id) => moveChild(context, retireMove(tree, id), rid)),
    );
    let after = state.retireAfter;
    let moved = 0;
    let failed = false;
    for (const [i, id] of children.entries()) {
      const one = done[i];
      if (one === undefined || one === false) {
        failed = true;
        break;
      }
      after = id;
      // Its maker is told of the agents that report to them now: a retired or revoked one moves for
      // the record, and reports to nobody.
      if (one === "live") moved++;
    }
    TreeSql.advanceRetireChildren(sql, {
      after,
      gen: state.retireGen,
      moved,
    });
    return failed;
  }
  if (state.retirePhase === "repos") {
    const page = await handPage(
      context,
      entity.ownerId,
      state.reposCursor,
      entity.retiredAt,
      rid,
    );
    if (page === undefined) return true;
    TreeSql.advanceRetireRepos(sql, page);
    return false;
  }
  if (state.workPending) {
    const tree = AgentsSql.selectTree(sql, entity.accountId);
    // Nobody above it: its work stays where it is.
    if (tree === undefined) {
      TreeSql.advanceRetireWork(sql, {
        done: true,
        next: null,
        handed: 0,
        above: 0,
        unreached: 0,
        still: false,
      });
      return false;
    }
    const page = await workPage(
      context,
      tree,
      entity.ownerId,
      state.workAfter,
      state.attempt,
      rid,
    );
    if (page === undefined) return true;
    context.storage.transactionSync(() => {
      const now = TreeSql.advanceRetireWork(sql, page);
      if (now.workPending) return;
      const elsewhere = TreeSql.selectElsewhere(sql);
      const { left, ...news } = retiredNews(entity.login, now, elsewhere);
      const heard = left ? undefined : retiredHeard(context, tree);
      if (heard !== "unsaid")
        enqueueNotice(context, {
          to: tree.creatorId,
          ...news,
          ...(heard === "read" ? { read: true } : {}),
          ...(elsewhere.still ? { still: true } : {}),
          files: true,
          at: Date.now(),
        });
      const above = aboveMaker(tree);
      if (above !== undefined && elsewhere.above > 0)
        enqueueNotice(context, {
          to: above,
          title:
            entity.login +
            " was retired: " +
            plural(elsewhere.above, "open item was", "open items were") +
            " handed to you, which its maker can't reach",
          handed: true,
          at: Date.now(),
        });
    });
    // A repository that has more takes this page again, at once; one that failed, after a backoff
    // (never at once: a hand-back that fails every time would otherwise run as fast as the queue).
    return page.failed;
  }
  return false;
}

/**
 * One page of this agent's children told its new chain (up to RECHAIN_PAGE), as auth acting for
 * this agent, their creator: each heads it with this agent and starts its own children's page. The
 * cursor stops before the first that failed; true after a failure.
 */
async function rechainPage(
  context: Account.Context,
  after: number,
  gen: number,
  rid: string,
): Promise<boolean> {
  const { sql, entity, env } = context;
  const tree = AgentsSql.selectTree(sql, entity.accountId);
  if (tree === undefined) {
    TreeSql.advanceRechain(sql, gen, Number.MAX_SAFE_INTEGER);
    return false;
  }
  const chain = [entity.accountId, ...tree.chain];
  const children = TreeSql.pageChildren(sql, after, RECHAIN_PAGE);
  const done = await Promise.all(
    children.map(async (childId) => {
      try {
        await AgentsClient.rechainAgent(
          {
            AccountDomain: env.AccountDomain,
            token: await claimFor(
              context,
              "tree",
              "auth",
              entity.accountId,
              rid,
            ),
          },
          { accountId: childId },
          { to: entity.accountId, chain },
        );
        return true;
      } catch (error) {
        logRefused(`rechaining child ${childId}`, error, CHILD_MOVED_ON);
        return isFinal(error);
      }
    }),
  );
  let reached = after;
  let failed = false;
  for (const [i, id] of children.entries()) {
    if (done[i] !== true) {
      failed = true;
      break;
    }
    reached = id;
  }
  TreeSql.advanceRechain(sql, gen, reached);
  return failed;
}

/**
 * The tree/step message (must not be lost; never throws): the listing if it's owed (1), then one
 * page of work, its cursor stopping before the first that failed: a revoke's cascade (CASCADE_PAGE)
 * first, else pending moves, else a
 * retirement's hand-back (retirePage), else a new chain. What's left queues the next step: at once
 * after progress (a retired agent's work not before WORK_AFTER_MS), with backoff after a failure.
 */
async function step(context: Account.Context): Promise<void> {
  const { sql } = context;
  const rid = crypto.randomUUID();
  const state = TreeSql.selectState(sql);
  let failed = false;
  if (state.listedDirty) {
    if (await tellListing(context, state.markAt, rid))
      TreeSql.clearListed(sql, state.markAt);
    else failed = true;
  }
  if (!failed && state.cascadeAt !== null) {
    const page = TreeSql.selectState(sql);
    const children = TreeSql.pageChildren(sql, page.after, CASCADE_PAGE);
    const done = await Promise.all(
      children.map((id) => revokeChild(context, id, rid)),
    );
    let after = page.after;
    let reached = 0;
    for (const [i, id] of children.entries()) {
      if (done[i] !== true) {
        failed = true;
        break;
      }
      after = id;
      reached++;
    }
    TreeSql.advanceCascade(sql, { after, gen: page.gen, reached });
  } else if (!failed && TreeSql.hasMoves(sql)) {
    // Before a retirement's page, which waits for them, and so never finds a child that's moving.
    failed = await movePage(context, rid);
  } else if (!failed && (state.retirePhase !== null || state.workPending))
    failed = await retirePage(context, rid);
  else if (!failed && state.rechainAfter !== null)
    failed = await rechainPage(
      context,
      state.rechainAfter,
      state.rechainGen,
      rid,
    );
  const now = Date.now();
  context.storage.transactionSync(() => {
    const next = TreeSql.selectState(sql);
    const soon =
      next.listedDirty ||
      next.cascadeAt !== null ||
      next.retirePhase !== null ||
      next.rechainAfter !== null ||
      TreeSql.hasMoves(sql);
    const owed = soon || next.workPending;
    const from = soon ? now : (context.entity.retiredAt ?? 0) + WORK_AFTER_MS;
    const attempt = failed ? next.attempt + 1 : 0;
    TreeSql.setQueued(sql, owed, attempt);
    if (!owed) return;
    QueueSql.enqueue(
      sql,
      { type: "tree/step" },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: failed
          ? now + Math.min(RETRY_BASE_MS * 2 ** next.attempt, RETRY_CAP_MS)
          : Math.max(now, from),
        failing: failed ? true : undefined,
      },
    );
  });
}

export type { TreeNotice };
export {
  CASCADE_PAGE,
  requireRestorer,
  requireRetirer,
  requireRevoker,
  STEP_COST,
  tellNotice,
  addBelow,
  parseBelow,
  addChild,
  parseChild,
  cancelMaking,
  dropChild,
  adopt,
  requireAdopter,
  parseMaking,
  startMaking,
  parseCreator,
  parseRechain,
  parseReassign,
  reassign,
  rechain,
  rechainBodyOf,
  pendingMove,
  orgCalling,
  queueListed,
  retireMove,
  recordChild,
  restore,
  restoreForOrg,
  retire,
  revoke,
  revokeForOrg,
  isCascade,
  step,
  stopForOrg,
};
