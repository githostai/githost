// Who gets access back with a deleted repository, asked before it's restored. Its row has left the listing while
// who had access stays (DirectorySql.unlistRepo), so it's read from the grants as they hold now: what was taken
// away since the delete, or ended with somebody's leaving, doesn't come back.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import * as AccessSetSql from "./access-set-sql.ts";
import * as ReachOps from "./reach-ops.ts";
import * as ReachSql from "./reach-sql.ts";
import type * as Reach from "./reach.ts";

/** The most of each a question names or counts; past it, `more`. */
const RETURNING_MAX = 100;

/**
 * `GET /reach/repos/:repoId/returning`: the owner's, in their own Tenant, as restoring it from its settings is. An
 * agent is said at what it would act with: no more than the person it acts for has there. Where that person isn't
 * known, or an organization has since refused an agent somebody brought, it's said at its own role: this may say too
 * much, never too little. Calls: at most one, the
 * directory's, for whom agents act where this Tenant doesn't keep their chain.
 */
async function returning(
  access: Tenant.ContextAccess,
  repoId: number,
): Promise<Reach.ReturningAnswer> {
  const { context } = access;
  const { sql, entity } = context;
  TenantAuth.requireOwner(access, "read");
  // One that's listed isn't coming back: its People page says who has access.
  if (DirectorySql.selectRepo(sql, repoId) !== undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const held = ReachSql.listAccess(sql, repoId, 0, RETURNING_MAX + 1);
  const rows = held.slice(0, RETURNING_MAX);
  const actsFor = await ReachOps.personsOf(
    context,
    rows.map((r) => r.accountId).filter(isAgentId),
  );
  const accounts = rows.flatMap((r) => {
    const person = actsFor.get(r.accountId);
    const cap =
      person === undefined || person === entity.tenantId
        ? r.rank
        : ReachSql.rankOn(
            sql,
            repoId,
            person,
            { public: false, direct: true },
            entity.tenantId,
          );
    const role = ReachSql.roleAt(Math.min(r.rank, cap));
    return role === null ? [] : [{ accountId: r.accountId, role }];
  });
  const teams = ReachSql.repoTeams(sql, repoId, 0, RETURNING_MAX + 1);
  const all = AccessSetSql.countReaching(sql, repoId, RETURNING_MAX + 1);
  return {
    accounts,
    teams: teams
      .slice(0, RETURNING_MAX)
      .map((t) => ({ slug: t.slug, name: t.name, role: t.role })),
    base: entity.kind === "Organization" ? ReachSql.selectBase(sql) : null,
    all: Math.min(all, RETURNING_MAX),
    invited: ReachSql.countRepoInvitations(sql, repoId, Date.now()),
    more:
      held.length > RETURNING_MAX ||
      teams.length > RETURNING_MAX ||
      all > RETURNING_MAX,
  };
}

export { returning };
