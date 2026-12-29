// Blocking a person (githost/githost#363): the account itself, or an owner of the organization, keeps the list.
// A block is refused for anyone with a standing here (a member, or a direct role on a repository): that's taken
// away first, so a block never quietly overrides a role someone was given. Rows their agents hold stay, and give
// nothing while the block lasts (ReachOps.role reads it for every link of a chain). Blocking withdraws their
// pending invitations here in the same act, as GitHub cancels them, and takes away their roles on deleted
// repositories, which no page lists, so restoring one brings nobody blocked back. Each block and unblock is audited, and the
// repositories asking hear at once (ReachAskersOps.changed), so a cached role doesn't outlive it,
// and the directory's copy is told (blocks-tell.ts).
import { HttpError } from "@githost/lib/http-error";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "../audit-acts.ts";
import * as AccessSetSql from "../reach/access-set-sql.ts";
import * as ReachAskersOps from "../reach/reach-askers-ops.ts";
import * as ReachOps from "../reach/reach-ops.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as ReachToldOps from "../reach/reach-told-ops.ts";
import * as TenantAuth from "../tenant-auth.ts";
import * as ViewsOps from "../views/views-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as Blocks from "./blocks.ts";
import * as BlocksSql from "./blocks-sql.ts";
import * as BlocksTell from "./blocks-tell.ts";

function refuse(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/** They have a standing here: which, for a page to lead to where it's taken away. */
function hasStanding(
  where: { readonly member: true } | { readonly repo: string | undefined },
  message: string,
): never {
  throw new HttpError({
    status: 422,
    type: "has-standing",
    message,
    errors: [
      "member" in where
        ? { resource: "Member", field: "role", code: "custom" }
        : { resource: "Repository", field: where.repo ?? "", code: "custom" },
    ],
  });
}

/** `GET /blocks`: whom it blocks, newest first (its owners). */
function list(access: Tenant.ContextAccess): Blocks.Val[] {
  TenantAuth.requireOwner(access, "read");
  return BlocksSql.selectAll(access.context.sql, Blocks.MAX_BLOCKS);
}

/** `GET /blocks/:accountId`: whether it blocks them (its owners): the block, or 404. */
function one(access: Tenant.ContextAccess, accountId: number): Blocks.Val {
  TenantAuth.requireOwner(access, "read");
  return (
    BlocksSql.selectOne(access.context.sql, accountId) ??
    refuse(404, "not-found", "Not blocked")
  );
}

/**
 * `PUT /blocks/:accountId`: block them (the front refuses an organization, whose kind it reads). 422 for this
 * account itself, someone with a standing
 * here (say which), or past MAX_BLOCKS. Blocking again changes nothing.
 */
function put(access: Tenant.ContextAccess, accountId: number): void {
  const { context } = access;
  const by = TenantAuth.requireOwner(access, "write");
  const t = context.entity;
  if (accountId === t.tenantId || accountId === by.id)
    refuse(422, "validation", "You can't block yourself");
  const sql = context.sql;
  if (BlocksSql.selectOne(sql, accountId) !== undefined) return;
  const member = ReachSql.selectMember(sql, accountId);
  if (member !== undefined)
    hasStanding(
      { member: true },
      "They're " +
        (member.role === "owner" ? "an owner" : "a member") +
        " of this organization: remove them first, then block them",
    );
  // A role on a deleted repository doesn't stand in the way: no page lists it, so the block takes it away.
  const repo = ReachSql.selectAccessName(sql, accountId);
  if (
    repo !== undefined ||
    AccessSetSql.selectAgentAll(sql, accountId) !== undefined
  )
    hasStanding(
      { repo },
      "They have a role on " +
        (repo ?? "all of these repositories") +
        ": remove it first, then block them",
    );
  if (BlocksSql.count(sql) >= Blocks.MAX_BLOCKS)
    refuse(
      422,
      "validation",
      "At most " + String(Blocks.MAX_BLOCKS) + " people can be blocked",
    );
  const now = Date.now();
  AuditActs.byCaller(access, now, () => {
    if (!BlocksSql.insert(sql, accountId, by.id, now)) return;
    for (const invite of ReachSql.removeInvitationsOf(sql, accountId))
      ViewsOps.uninvited(context, accountId, invite, now);
    ReachOps.endDeletedRoles(
      context,
      accountId,
      ReachToldOps.actorOf(access),
      AuditSql.currentCause(sql),
      now,
    );
    ReachAskersOps.changed(context);
    BlocksTell.queueUntold(context);
  });
}

/** `DELETE /blocks/:accountId`: unblock them; unblocking someone not blocked changes nothing. */
function remove(access: Tenant.ContextAccess, accountId: number): void {
  const { context } = access;
  TenantAuth.requireOwner(access, "write");
  AuditActs.byCaller(access, Date.now(), () => {
    if (!BlocksSql.remove(context.sql, accountId)) return;
    ReachAskersOps.changed(context);
    BlocksTell.queueUntold(context);
  });
}

export { list, one, put, remove };
