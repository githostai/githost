// Deleting an organization, and restoring it (githost/githost#362; the wiki's "Deleting an
// organization"). The mark is this Account's OrgDeletion row, set in one act with its audit entry and
// the stream's `account/deletion` for the organization's Tenant. The directory's copy is written on
// the request and again by `deletion/told` until it holds, so a lost write is never a mark only half
// set. Nothing is removed here: what stops at once, and the purge when the window ends, follow from
// the mark.
import { clearOrgDeleted, markOrgDeleted } from "@githost/directory/accounts";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import { signInRequired } from "../route-guard.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import type * as Deletion from "./deletion.ts";
import * as DeletionSql from "./deletion-sql.ts";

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
 * Who deletes or restores an organization: an owner of it, signed in themselves. Never a token, a
 * session a token opened, an agent or a connector, however wide: it stops every agent and ends every
 * computer the organization has. Its Tenant says who owns it (1). 403 otherwise; 404 for anyone who
 * isn't a member, as for an organization they can't see.
 */
async function requireOwner(
  access: Account.ContextAccess,
  what: string,
): Promise<{ readonly id: number; readonly login: string }> {
  const { entity } = access.context;
  if (entity.type !== "Organization") throw gone();
  const principal = AccountOps.principalOf(access);
  if (
    principal === undefined ||
    principal.kind !== "user" ||
    principal.credential.kind !== "signed-in"
  )
    throw signInRequired(
      what +
        " takes an owner of it, signed in to githost themselves: never a token or an agent.",
    );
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
 * Whether they may restore it: an owner, signed in themselves.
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
  return standing.owner && principal.credential.kind === "signed-in";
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
    return true;
  });
  if (set) await tell(access);
  return { deletion: markOf(context) ?? null, mayRestore: true };
}

/**
 * DELETE /deletion: an owner restores the organization within its window, as it was. One act, as
 * remove's; 404 once the window has ended (the purge's), and for one that isn't deleted.
 */
async function restore(access: Account.ContextAccess): Promise<Deletion.View> {
  const { context } = access;
  const { entity } = context;
  const before = markOf(context);
  if (before === undefined) throw gone();
  await requireOwner(access, "Restoring an organization");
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
    return true;
  });
  if (cleared) await tell(access);
  return { deletion: null, mayRestore: false };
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
    console.error("deletion: the directory's copy, queued", error);
  }
  await StreamOps.deliverNow(context, rid);
}

/** The directory's copy of the mark as it stands now: set, or cleared. One subrequest. */
async function writeDirectory(context: Account.Context): Promise<void> {
  const w = { reads: context.directory, expected: DIRECTORY_MIGRATIONS };
  const mark = markOf(context);
  const id = context.entity.accountId;
  if (mark === undefined) await clearOrgDeleted(w, id);
  else
    await markOrgDeleted(w, id, {
      at: mark.at,
      by: mark.byId,
      until: mark.until,
    });
}

/** deletion/told: the directory's copy again, as the mark stands when it runs. Throws to be retried. */
async function told(context: Account.Context): Promise<void> {
  await writeDirectory(context);
}

export {
  OPEN_WHILE_DELETED,
  markOf,
  refuseMaking,
  refuseWhileDeleted,
  remove,
  restore,
  told,
  view,
};
