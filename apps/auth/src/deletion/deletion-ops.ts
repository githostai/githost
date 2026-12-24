// Deleting an organization, and restoring it (githost/githost#362; the wiki's "Deleting an
// organization"). The mark is this Account's OrgDeletion row, set in one act with its audit entry and
// the stream's `account/deletion` for the organization's Tenant. The directory's copy is written on
// the request and again by `deletion/told` until it holds, so a lost write is never a mark only half
// set. Nothing is removed here: what stops at once, and the purge when the window ends, follow from
// the mark. Its agents are stopped and revoked at once, and given back by a restore, by the walk each
// act starts (step), a page of them a run of the queue.
import { failureLine } from "@githost/lib/failure-line";
import { clearOrgDeleted, markOrgDeleted } from "@githost/directory/accounts";
import { orgMaker } from "@githost/directory/read";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as BillingOps from "../billing/billing-ops.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import { organizationsCap } from "../caps/organizations-cap.ts";
import { actsAsPerson } from "@githost/lib/claims";
import * as RunnerOps from "../runner/runner-ops.ts";
import { signInRequired } from "../route-guard.ts";
import { signService } from "../sign.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import type * as Deletion from "./deletion.ts";
import * as DeletionClient from "./deletion-client.ts";
import * as DeletionSql from "./deletion-sql.ts";
import * as DeletionWords from "./deletion-words.ts";

/** Agents a walk's step calls, one each: member-left's page, for the same calls. */
const DELETION_PAGE = 8;
/** A step's subrequests at most: its agents. */
const STEP_COST = DELETION_PAGE;
/** How long before nobody can restore it its owners are reminded that they still can. */
const REMIND_BEFORE_MS = 7 * 24 * 3600_000;
/** How long a step that couldn't reach an agent waits before it tries again. */
const STEP_RETRY_MS = 30_000;

/** What a principal may still ask of a deleted organization's Account: whether it's deleted, its delete again (answered as it stands), and Restore. */
const OPEN_WHILE_DELETED: ReadonlySet<string> = new Set([
  "GET /deletion",
  "PUT /deletion",
  "DELETE /deletion",
]);

/** The mark, or undefined while the organization stands (and always for a person or an agent). */
function markOf(context: Account.Context): Deletion.Mark | undefined {
  const { entity, sql } = context;
  return entity.type === "Organization"
    ? DeletionSql.selectMark(sql, entity.accountId)
    : undefined;
}

/**
 * A deleted organization is found by nobody: every request a person, an agent or a connector makes of
 * it is 404, as for one that never was, but asking whether it's deleted and its owners' Restore. What
 * githost's own objects ask goes on, since stopping its agents and the purge are made of that.
 */
function refuseWhileDeleted(access: Account.ContextAccess, key: string): void {
  if (OPEN_WHILE_DELETED.has(key)) return;
  if (AccountOps.principalOf(access) === undefined) return;
  if (markOf(access.context) !== undefined) throw gone();
}

/** Making an agent of a deleted organization, whoever asks: its agents all stop, and none is added. */
function refuseMaking(context: Account.Context): void {
  if (markOf(context) !== undefined) throw gone();
}

const gone = (): HttpError =>
  new HttpError({ status: 404, type: "not_found", message: "Not Found" });

/**
 * Who deletes or restores an organization: an owner of it, as themselves (lib's actsAsPerson: signed
 * in, on their full-access token, or in an app they connected). Never a fine-grained token or an agent, however
 * wide: it stops every agent and ends every computer the organization has. Its Tenant says who owns it (1). 403 otherwise; 404 for anyone who
 * isn't a member, as for an organization they can't see.
 */
async function requireOwner(
  access: Account.ContextAccess,
  what: string,
): Promise<{ readonly id: number; readonly login: string }> {
  const { entity } = access.context;
  if (entity.type !== "Organization") throw gone();
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || !actsAsPerson(principal))
    throw signInRequired(what + " takes an owner of it, themselves.");
  const standing = await AccountOps.orgStandingOf(
    access,
    entity.accountId,
    principal.id,
  );
  if (!standing.member) throw gone();
  if (!standing.owner)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only an owner of " + entity.login + " can do this",
    });
  return { id: principal.id, login: principal.login };
}

/** GET /deletion: the mark, for whoever may know the organization (its page says why it's gone). */
async function view(access: Account.ContextAccess): Promise<Deletion.View> {
  const mark = markOf(access.context);
  if (mark === undefined) return { deletion: null, mayRestore: false };
  return { deletion: mark, mayRestore: await requireMember(access) };
}

/**
 * A member of the organization (its Tenant says, 1); 404 for anyone else, the organization unseen.
 * Whether they may restore it: an owner, as themselves (actsAsPerson).
 */
async function requireMember(access: Account.ContextAccess): Promise<boolean> {
  const { entity } = access.context;
  const principal = AccountOps.principalOf(access);
  if (principal === undefined) return false;
  if (principal.kind !== "user") throw gone();
  const standing = await AccountOps.orgStandingOf(
    access,
    entity.accountId,
    principal.id,
  );
  if (!standing.member) throw gone();
  return standing.owner && actsAsPerson(principal);
}

/**
 * PUT /deletion: an owner deletes the organization, restorable for RESTORE_WINDOW_MS. One act: the
 * mark, its audit entry, the Tenant's `account/deletion` and the directory's `deletion/told`; then the
 * directory (1) and the Tenant (1) are told on the request, and the queue tells either again until
 * it holds. A repeat answers the mark that stands.
 */
async function remove(access: Account.ContextAccess): Promise<Deletion.View> {
  const by = await requireOwner(access, "Deleting an organization");
  const { context } = access;
  const { entity } = context;
  const now = Date.now();
  const mark: Deletion.Mark = {
    at: now,
    byId: by.id,
    byLogin: by.login,
    until: now + RESTORE_WINDOW_MS,
  };
  const set = AuditActs.byCaller(access, now, () => {
    if (!DeletionSql.insertMark(context.sql, entity.accountId, mark))
      return false;
    AuditSql.entry(context.sql, {
      what: "account",
      who: null,
      on: { kind: "organization", id: entity.accountId },
      before: { deleted: false },
      after: { deleted: true, restorableUntil: mark.until },
    });
    StreamOps.record(
      context,
      {
        type: "account/deletion",
        accountId: entity.accountId,
        deletion: { at: mark.at, by: mark.byId, until: mark.until },
      },
      now,
    );
    queueTold(context, now);
    DeletionSql.putWalk(context.sql, entity.accountId, "stop", now);
    queueStep(context, now);
    RunnerOps.endWithOrg(context);
    BillingOps.endWithOrg(context, now);
    QueueSql.enqueue(
      context.sql,
      { type: "deletion/remind", at: mark.at },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: mark.until - REMIND_BEFORE_MS,
      },
    );
    QueueSql.enqueue(
      context.sql,
      { type: "deletion/end", at: mark.at },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: mark.until },
    );
    return true;
  });
  if (set) await tell(access);
  return { deletion: markOf(context) ?? null, mayRestore: true };
}

/**
 * A deleted organization gave its place back, so a restore takes one of its maker's again, whoever
 * restores it (githost/githost#769): 422 where they have none, saying what frees one. The directory's
 * count (1) and the maker's cap (1). Two restores at once may both find the last place: the maker is
 * then one over, and can make no more until they're under.
 */
async function requirePlace(
  access: Account.ContextAccess,
  by: number,
): Promise<void> {
  const { context, rid } = access;
  const { entity, directory, env } = context;
  const maker = await orgMaker(directory, entity.accountId);
  if (maker === undefined) return;
  const cap = await organizationsCap(env, rid, maker.id);
  if (maker.made < cap) return;
  const [has, another, whom] =
    maker.id === by
      ? ["you've", "another you made", "you"]
      : [maker.login + " has", "another they made", "them"];
  throw new HttpError({
    status: 422,
    type: "too_many_organizations",
    message:
      `There's no place for ${entity.login}: ${has} made ${String(maker.made)} organizations that ` +
      `still exist, and one person may have ${String(cap)}. Delete ${another}, or ask a site ` +
      `administrator to raise the limit for ${whom}, then restore ${entity.login}`,
  });
}

/**
 * DELETE /deletion: an owner restores the organization within its window, as it was. One act, as
 * remove's; 422 where its maker has no place for it (requirePlace, 2); 404 once the window has ended (the purge's), and for one that isn't deleted.
 */
async function restore(access: Account.ContextAccess): Promise<Deletion.View> {
  const { context } = access;
  const { entity } = context;
  const before = markOf(context);
  if (before === undefined) throw gone();
  const by = await requireOwner(access, "Restoring an organization");
  await requirePlace(access, by.id);
  const now = Date.now();
  if (now >= before.until) throw gone();
  const cleared = AuditActs.byCaller(access, now, () => {
    if (!DeletionSql.deleteMark(context.sql, entity.accountId)) return false;
    AuditSql.entry(context.sql, {
      what: "account",
      who: null,
      on: { kind: "organization", id: entity.accountId },
      before: { deleted: true, restorableUntil: before.until },
      after: { deleted: false },
    });
    StreamOps.record(
      context,
      { type: "account/deletion", accountId: entity.accountId, deletion: null },
      now,
    );
    queueTold(context, now);
    DeletionSql.putWalk(context.sql, entity.accountId, "restore", now);
    queueStep(context, now);
    return true;
  });
  if (cleared) await tell(access);
  return { deletion: null, mayRestore: false };
}

/**
 * PUT /agents-stopped: an owner stops every agent of the organization that has a session open, as Stop
 * does each: its runner pushes its work, and it's started again by an owner. What the confirmation
 * offers before a delete, which would lose work not pushed. 409 while a restore is still giving agents
 * back, whose walk this would replace.
 */
async function pause(access: Account.ContextAccess): Promise<void> {
  await requireOwner(access, "Stopping every agent of an organization");
  const { context } = access;
  const { entity, sql } = context;
  const now = Date.now();
  AuditActs.byCaller(access, now, () => {
    // Read here, after the wait for its Tenant: a delete or a restore may have come meanwhile.
    if (markOf(context) !== undefined) throw gone();
    if (DeletionSql.selectWalk(sql, entity.accountId)?.kind === "restore")
      throw new HttpError({
        status: 409,
        type: "restoring",
        message:
          entity.login +
          " is still being restored, with its agents stopped. Try again in a minute",
      });
    AuditSql.entry(sql, {
      what: "stop",
      who: null,
      on: { kind: "organization", id: entity.accountId },
      before: null,
      after: { at: now, agents: "working" },
    });
    DeletionSql.putWalk(sql, entity.accountId, "pause", now);
    queueStep(context, now);
    return true;
  });
}

function queueStep(
  context: Account.Context,
  scheduled: number,
  failing?: true,
): void {
  QueueSql.ensure(
    context.sql,
    { type: "deletion/agents" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled, failing },
  );
}

/**
 * deletion/agents: one step of the walk the last act started, up to DELETION_PAGE agents (1 each), in id
 * order. A pause's stops each that has a session open. A delete's stops and revokes each of the organization's agents, and keeps which it revoked; a
 * restore's un-revokes those, and one that never answered the delete but says the delete revoked it, and no other. The page is asked together, and the walk goes on past one
 * that doesn't answer, so it holds up nobody after it: once through, the walk comes back to each every
 * STEP_RETRY_MS until all have answered, and then ends. A newer act's walk replaces this one, and
 * leaves its cursor alone. Never throws.
 */
async function step(context: Account.Context): Promise<void> {
  const { sql, env, entity } = context;
  const orgId = entity.accountId;
  const walk = DeletionSql.selectWalk(sql, orgId);
  if (walk === undefined) return;
  const mark = markOf(context);
  // The mark a stop walks for is gone, or a restore's came back: the act that did it started its own.
  if ((walk.kind === "stop") !== (mark !== undefined)) {
    DeletionSql.finishWalk(sql, orgId, walk.at);
    return;
  }
  const page =
    walk.kind === "restore"
      ? DeletionSql.revokedAfter(sql, walk.after, DELETION_PAGE)
      : AgentsSql.ownedIdsAfter(sql, walk.after, DELETION_PAGE);
  const last = page.at(-1);
  // Once through them all, those to come back to.
  const ids =
    last === undefined
      ? DeletionSql.missedDue(sql, Date.now(), DELETION_PAGE)
      : page;
  if (ids.length === 0) {
    const next = DeletionSql.nextMissed(sql);
    if (next === undefined) DeletionSql.finishWalk(sql, orgId, walk.at);
    else queueStep(context, next, true);
    return;
  }
  const agents = {
    AccountDomain: env.AccountDomain,
    token: await signService({
      keys: env.SERVICE_KEYS,
      purpose: "org-deleted",
      aud: ["auth"],
      acting: { for: orgId },
      rid: crypto.randomUUID(),
    }),
  };
  // Together: each answers for itself alone, and asking one again changes nothing.
  const answers = await Promise.all(
    ids.map(async (accountId): Promise<boolean> => {
      try {
        if (mark !== undefined) {
          const { revoked } = await DeletionClient.agentDeleted(
            agents,
            { accountId },
            { org: entity.login, at: mark.at },
          );
          if (revoked) DeletionSql.insertRevoked(sql, accountId);
        } else if (walk.kind === "pause") {
          await DeletionClient.agentStopped(
            agents,
            { accountId },
            { org: entity.login },
          );
        } else {
          await DeletionClient.agentRestored(
            agents,
            { accountId },
            // A restore's page is of those the delete heard it revoked; one it comes back to may not be.
            {
              sure: last !== undefined || DeletionSql.isRevoked(sql, accountId),
            },
          );
          DeletionSql.deleteRevoked(sql, accountId);
        }
        return true;
      } catch (error) {
        console.error(
          failureLine(
            `deletion: an agent didn't answer ${String(accountId)}`,
            error,
          ),
        );
        return false;
      }
    }),
  );
  const askAt = Date.now() + STEP_RETRY_MS;
  // A newer act's walk replaced this one as it waited, and goes through them all itself. But a restore
  // goes only through those known to be revoked, so it's told of the ones that didn't answer the delete.
  const newest = DeletionSql.selectWalk(sql, orgId);
  if (newest?.at !== walk.at) {
    if (newest?.kind === "restore" && walk.kind === "stop")
      ids.forEach((id, i) => {
        if (answers[i] !== true) DeletionSql.putMissed(sql, id, askAt);
      });
    return;
  }
  ids.forEach((id, i) => {
    if (answers[i] === true) DeletionSql.deleteMissed(sql, id);
    else DeletionSql.putMissed(sql, id, askAt);
  });
  if (last !== undefined) DeletionSql.advanceWalk(sql, orgId, walk.at, last);
  // Failing for as long as any agent hasn't answered, whichever page this was.
  const missed = DeletionSql.nextMissed(sql) !== undefined;
  queueStep(context, Date.now(), missed ? true : undefined);
}

/**
 * In the transaction that finishes making `agentId`, begun before the organization was deleted: its
 * walk may have passed it by, so it comes back to it, or starts again where it had ended.
 */
function made(context: Account.Context, agentId: number, now: number): void {
  if (markOf(context) === undefined) return;
  const { sql, entity } = context;
  if (DeletionSql.selectWalk(sql, entity.accountId) === undefined)
    DeletionSql.putWalk(sql, entity.accountId, "stop", now);
  else DeletionSql.putMissed(sql, agentId, now);
  queueStep(context, now);
}

/** `PUT /org-deleted`'s body. */
function parseAgentDeleted(body: unknown): {
  readonly org: string;
  readonly at: number;
} {
  const org: unknown =
    body instanceof Object ? Reflect.get(body, "org") : undefined;
  const at: unknown =
    body instanceof Object ? Reflect.get(body, "at") : undefined;
  if (typeof org !== "string" || org === "" || !Number.isSafeInteger(at))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "org-deleted takes {org, at}",
    });
  return { org, at: Number(at) };
}

/** `PUT /org-stopped`'s body. */
function parseAgentStopped(body: unknown): { readonly org: string } {
  const org: unknown =
    body instanceof Object ? Reflect.get(body, "org") : undefined;
  if (typeof org !== "string" || org === "")
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "org-stopped takes {org}",
    });
  return { org };
}

function queueTold(context: Account.Context, now: number): void {
  QueueSql.enqueue(
    context.sql,
    { type: "deletion/told" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

/**
 * On the request, what the queue would do next: the directory's copy (1) and the Tenant's (1). Either
 * failing leaves it to the queue, and the answer stands: the mark is this Account's.
 */
async function tell(access: Account.ContextAccess): Promise<void> {
  const { context, rid } = access;
  try {
    await writeDirectory(context);
  } catch (error) {
    console.error(failureLine("deletion: the directory's copy, queued", error));
  }
  await StreamOps.deliverNow(context, rid);
}

/**
 * The directory's copy of the mark as it stands now: set, or cleared. One subrequest. An act that came
 * while it was written may have written its own first, and been undone by this one, so then
 * `deletion/told` writes it again.
 */
async function writeDirectory(context: Account.Context): Promise<void> {
  const w = { reads: context.directory, expected: DIRECTORY_MIGRATIONS };
  const mark = markOf(context);
  const id = context.entity.accountId;
  try {
    if (mark === undefined) await clearOrgDeleted(w, id);
    else
      await markOrgDeleted(w, id, {
        at: mark.at,
        by: mark.byId,
        until: mark.until,
      });
  } finally {
    if (markOf(context)?.at !== mark?.at) queueTold(context, Date.now());
  }
}

/**
 * deletion/remind: a week before the organization deleted at `at` can't be restored any more, its owners
 * hear it, with where to. Nothing for one restored since, one deleted again (which has its own), or one
 * whose time is over by the time this runs. No calls: the notice is delivered from its own queue.
 */
function remind(context: Account.Context, at: number, now: number): void {
  const mark = markOf(context);
  if (mark?.at !== at || now >= mark.until) return;
  const { login } = context.entity;
  context.storage.transactionSync(() => {
    NoticeOps.record(
      context,
      DeletionWords.endsKey(mark),
      DeletionWords.endsWords(login, mark, null),
      "/" + login,
      now,
    );
  });
}

/** deletion/told: the directory's copy again, as the mark stands when it runs. Throws to be retried. */
async function told(context: Account.Context): Promise<void> {
  await writeDirectory(context);
}

export {
  OPEN_WHILE_DELETED,
  STEP_COST,
  made,
  markOf,
  parseAgentDeleted,
  parseAgentStopped,
  pause,
  refuseMaking,
  refuseWhileDeleted,
  remind,
  remove,
  restore,
  step,
  told,
  view,
};
