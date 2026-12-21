// The invitations to a repository nobody has answered, and which agents made it, for its export
// (githost/githost#197). Read as the rest of a repository's access is, by its admin or a site
// administrator.
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import * as ReachSql from "./reach-sql.ts";
import * as WaitingList from "./waiting-list.ts";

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
 * A repository's admin, or a site administrator, who exports a `deleted` one's too, where
 * the directory says it is: it has left the listing here, while its invitations and makers stay until
 * it's purged (removeRepo, MadeRepos), for whoever undeletes it. One missing otherwise is refused.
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

/** `GET /reach/waiting`: a repository's that haven't lapsed. */
function waiting(
  access: Tenant.ContextAccess,
  q: {
    readonly repoId: number;
    readonly after: number;
    readonly limit: number;
    readonly deleted: boolean;
  },
  now: number,
): WaitingList.WaitingPage {
  const { context } = access;
  requireReader(access, q.repoId, q.deleted);
  const rows = ReachSql.listInvitations(
    context.sql,
    q.repoId,
    "repo",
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

/**
 * `GET /reach/repos/:repoId/makers`. One page is all of them: only the agent that made a repository is
 * recorded (ReachOps.made).
 */
function makers(
  access: Tenant.ContextAccess,
  repoId: number,
  deleted: boolean,
): WaitingList.Makers {
  const { context } = access;
  requireReader(access, repoId, deleted);
  return {
    agentIds: ReachSql.selectMakers(context.sql, repoId, WaitingList.MAX_PAGE),
  };
}

export { makers, waiting };
