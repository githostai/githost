// The invitations nobody has answered, and which agents made a repository, in the instance's backup and
// brought back from one (githost/githost#197). Read as the rest of a repository's access is, by its
// admin or a site administrator's backup; written by the instance's restore alone (S(api,
// instance-restore)).
//
// An invitation comes back as it stood: by whom, since when, and lapsing when it would have. It's the
// same invitation, so nobody is told of it again and it counts toward no day's limit; the invitee's
// home is told, since their list is there. One that has lapsed meanwhile, or whose invitee already has
// what it offers, stays out.
//
// Who made a repository says which agents reach it besides what their grants name. It goes in before
// the agents' grants do, which take it in as they arrive (made-repos.ts withMade).
//
// The same body sent again changes nothing.
import { isAgentId, ownersOfAgents } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import { HttpError } from "@githost/lib/http-error";
import * as AuditActs from "../audit-acts.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import { isIds, isInt, isObject, type Json } from "../tenant-parse.ts";
import { parsePaths } from "../../repo/paths.ts";
import { normalizePattern, validPattern } from "../../repo/patterns.ts";
import * as ViewsOps from "../views/views-ops.ts";
import * as MadeRepos from "./made-repos.ts";
import * as ReachAskersOps from "./reach-askers-ops.ts";
import * as ReachOps from "./reach-ops.ts";
import * as ReachSql from "./reach-sql.ts";
import * as Reach from "./reach.ts";
import * as WaitingBackup from "./waiting-backup.ts";
import * as WaitingBackupSql from "./waiting-backup-sql.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

/** The repository is this owner's, or 404. */
function requireRepo({ sql }: Tenant.Context, repoId: number): void {
  if (DirectorySql.selectRepo(sql, repoId) === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
}

/**
 * A repository's admin, or a site administrator's backup. The backup reads a `deleted` one's too, where
 * the directory says it is: it has left the listing here, while its invitations and makers stay until
 * it's purged (removeRepo, MadeRepos), for whoever undeletes it. One missing otherwise is refused.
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

/** `GET /reach/waiting`: the organization's, or a repository's with `repoId`, that haven't lapsed. */
function waiting(
  access: Tenant.ContextAccess,
  q: {
    readonly repoId: number | null;
    readonly after: number;
    readonly limit: number;
    readonly deleted: boolean;
  },
  now: number,
): WaitingBackup.WaitingPage {
  const { context } = access;
  if (q.repoId === null) {
    if (!TenantAuth.isSiteAdmin(access))
      TenantAuth.forbidden(
        "Only a site administrator's backup reads an organization's invitations here",
      );
  } else requireRepoOrBackup(access, q.repoId, q.deleted);
  const rows = ReachSql.listInvitations(
    context.sql,
    q.repoId,
    q.repoId === null ? "org" : "repo",
    now,
    q.after,
    q.limit,
  );
  return {
    invitations: rows.map((r) => ({
      inviteeId: r.inviteeId,
      role: r.role,
      refs: ReachSql.patterns(r.refs),
      paths: ReachSql.patterns(r.paths),
      invitedBy: r.invitedBy,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
    })),
    next: rows.length === q.limit ? (rows.at(-1)?.inviteId ?? null) : null,
  };
}

function refsOf(v: unknown): readonly string[] | null {
  if (v === null) return null;
  return Array.isArray(v) && v.length > 0 && v.every(validPattern)
    ? v.map(normalizePattern)
    : invalid("refs must be a non-empty list of ref patterns, or null");
}

function pathsOf(v: unknown): readonly string[] | null {
  if (v === null) return null;
  const paths = parsePaths(v, "paths");
  return typeof paths === "string" ? invalid(paths) : paths;
}

function waitingOf(v: unknown, repoId: number | null): WaitingBackup.Waiting {
  if (
    !isObject(v) ||
    !isInt(v.inviteeId) ||
    !isInt(v.invitedBy) ||
    !isInt(v.createdAt) ||
    !isInt(v.expiresAt)
  )
    return invalid("invitations: each as a backup has it");
  const { inviteeId, invitedBy, createdAt, expiresAt, role } = v;
  // None stands longer than one made here does.
  if (
    expiresAt <= createdAt ||
    expiresAt - createdAt > ReachOps.INVITATION_MS ||
    createdAt > Date.now()
  )
    return invalid("invitations: one's times aren't an invitation's");
  const when = { inviteeId, invitedBy, createdAt, expiresAt };
  if (repoId !== null)
    return Reach.isRole(role)
      ? { ...when, role, refs: refsOf(v.refs), paths: pathsOf(v.paths) }
      : invalid("role must be a repository role");
  // Only a person accepts an organization's, so an agent's could never be.
  if (isAgentId(inviteeId))
    return invalid("An agent isn't invited to an organization");
  return (role === "owner" || role === "member") &&
    v.refs === null &&
    v.paths === null
    ? { ...when, role, refs: null, paths: null }
    : invalid("role must be owner or member, with no refs or paths");
}

/** `POST /reach/waiting`'s body. */
function parse(body: Json): WaitingBackup.WaitingPut {
  const { repoId, invitations } = body;
  if (repoId !== null && !isInt(repoId))
    return invalid("repoId must be an id, or null for the organization");
  if (
    !Array.isArray(invitations) ||
    invitations.length > WaitingBackup.MAX_PAGE
  )
    return invalid(
      "invitations must be a list, at most " + String(WaitingBackup.MAX_PAGE),
    );
  return {
    repoId,
    invitations: invitations.map((i: unknown) => waitingOf(i, repoId)),
  };
}

/** The homes of the other owners' agents among `ids` that this Tenant doesn't know, from the directory in one read (none for none). */
async function homesToLearn(
  { sql, env }: Tenant.Context,
  ids: readonly number[],
): Promise<ReadonlyMap<number, number>> {
  const unknown = ids.filter(
    (id) =>
      isAgentId(id) &&
      DirectorySql.selectAccount(sql, id) === undefined &&
      ReachSql.selectAgentHome(sql, id) === null,
  );
  return await ownersOfAgents(reads(env.directory), unknown);
}

/** `POST /reach/waiting`: all that are still needed, or none. */
async function restoreWaiting(
  access: Tenant.ContextAccess,
  { repoId, invitations }: WaitingBackup.WaitingPut,
  now: number,
): Promise<WaitingBackup.WaitingRestored> {
  const { context } = access;
  const { sql, entity } = context;
  if (repoId !== null) requireRepo(context, repoId);
  else if (entity.kind !== "Organization")
    invalid("Only an organization has invitations to join it");
  const homes = await homesToLearn(
    context,
    invitations.map((i) => i.inviteeId),
  );
  const change = (): WaitingBackup.WaitingRestored => {
    // After the await: it's there still, as the writes go in.
    if (repoId !== null) requireRepo(context, repoId);
    for (const [agentId, home] of homes)
      ReachSql.putAgentHome(sql, agentId, home);
    let restored = 0;
    for (const i of invitations) {
      const has =
        repoId === null
          ? ReachSql.selectMember(sql, i.inviteeId) !== undefined
          : ReachSql.selectAccess(sql, repoId, i.inviteeId) !== undefined;
      if (has || i.expiresAt <= now) continue;
      const row = WaitingBackupSql.insertWaiting(sql, repoId, i);
      if (row === undefined) continue;
      restored++;
      ViewsOps.invited(
        context,
        {
          ...i,
          inviteId: row.inviteId,
          kind: repoId === null ? "org" : "repo",
          repoId,
        },
        now,
      );
    }
    const most = ReachOps.MAX_INVITATIONS;
    if (restored > 0 && WaitingBackupSql.countLive(sql, now, most + 1) > most)
      invalid("At most " + String(most) + " invitations can wait here at once");
    return { restored };
  };
  return AuditActs.byCaller(access, now, change, "restored");
}

/**
 * `GET /reach/repos/:repoId/makers`. One page is all of them: only the agent that made a repository is
 * recorded (ReachOps.made), or what a restore put back of that.
 */
function makers(
  access: Tenant.ContextAccess,
  repoId: number,
  deleted: boolean,
): WaitingBackup.Makers {
  const { context } = access;
  requireRepoOrBackup(access, repoId, deleted);
  return {
    agentIds: WaitingBackupSql.selectMakers(
      context.sql,
      repoId,
      WaitingBackup.MAX_PAGE,
    ),
  };
}

function parseMakers(body: Json): WaitingBackup.Makers {
  const { agentIds } = body;
  return isIds(agentIds) &&
    agentIds.length <= WaitingBackup.MAX_PAGE &&
    agentIds.every(isAgentId)
    ? { agentIds }
    : invalid(
        "agentIds must be a list of agents' ids, at most " +
          String(WaitingBackup.MAX_PAGE),
      );
}

/** `POST /reach/repos/:repoId/makers`: api has checked each is the repository owner's own agent. */
function restoreMakers(
  access: Tenant.ContextAccess,
  repoId: number,
  { agentIds }: WaitingBackup.Makers,
  now: number,
): void {
  const { context } = access;
  requireRepo(context, repoId);
  const change = (): void => {
    ReachSql.insertMadeRepo(context.sql, agentIds, repoId);
    // For one whose grant is here already; one whose grant is still to come takes it in then.
    for (const id of agentIds) MadeRepos.joined(context.sql, id);
    ReachAskersOps.changed(context);
  };
  AuditActs.byCaller(access, now, change, "restored");
}

export { makers, parse, parseMakers, restoreMakers, restoreWaiting, waiting };
