// Keeping team_ranks caught up (githost/githost#629): reach/team-ranks walks each change a page a
// step. What a step writes reads the places and grants as they stand when it runs, never as they were
// when the change was noted, so changes in any order come to the same rows. Until a step reaches a
// row, the row gives at most what its team does now (ReachSql's `member` term): an addition shows a
// step late, and a removal narrows from its act.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Tenant from "../tenant.ts";
import * as TeamRanksSql from "./team-ranks-sql.ts";

interface TeamRanksMessage {
  readonly type: "reach/team-ranks";
}

/** Rows a step raises, each a write of its key: a page of a team's grants, or of its people. */
const RAISE_PAGE = 50;
/** Rows a step writes again from a person's places, each reading every place they have. */
const REFRESH_PAGE = 10;

/** Queue the walk if any change waits; one read. In the act that changed a place or a grant, after it. */
function queueIfDue(context: Tenant.Context, now: number): void {
  if (!TeamRanksSql.anyDue(context.sql)) return;
  QueueSql.ensure(
    context.sql,
    { type: "reach/team-ranks" } satisfies TeamRanksMessage,
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

/**
 * `reach/team-ranks`: one page of the first change noted.
 * - A place that stands: its team's grants raise the person's rows. One that doesn't: the person's
 *   rows naming the team are written again from what they hold now.
 * - A grant that stands: its team's people's rows there are raised, and those naming it written again
 *   (it may have dropped). One that doesn't: the rows naming it are written again.
 * Queued again while any change waits.
 */
function step(context: Tenant.Context, now: number): void {
  const { sql } = context;
  const due = TeamRanksSql.firstDue(sql);
  if (due === undefined) return;
  const last = due.repoId === 0 ? placeStep(sql, due) : grantStep(sql, due);
  if (last === undefined) TeamRanksSql.deleteDue(sql, due);
  else TeamRanksSql.setDueAfter(sql, due, last);
  queueIfDue(context, now);
}

/** A place's page; where the walk goes on from, or undefined when it's done. */
function placeStep(
  sql: Tenant.Context["sql"],
  due: TeamRanksSql.Due,
): number | undefined {
  if (TeamRanksSql.placeStandsNow(sql, due.teamId, due.accountId)) {
    const grants = TeamRanksSql.grantsOf(
      sql,
      due.teamId,
      due.after,
      RAISE_PAGE,
    );
    TeamRanksSql.raise(
      sql,
      due.teamId,
      grants.map((g) => ({
        accountId: due.accountId,
        repoId: g.repoId,
        rank: g.rank,
      })),
    );
    return grants.length === RAISE_PAGE ? grants.at(-1)?.repoId : undefined;
  }
  const repos = TeamRanksSql.rowsOfPlace(
    sql,
    due.teamId,
    due.accountId,
    due.after,
    REFRESH_PAGE,
  );
  for (const repoId of repos) TeamRanksSql.refresh(sql, due.accountId, repoId);
  return repos.length === REFRESH_PAGE ? repos.at(-1) : undefined;
}

/** A grant's page; where the walk goes on from, or undefined when it's done. */
function grantStep(
  sql: Tenant.Context["sql"],
  due: TeamRanksSql.Due,
): number | undefined {
  const rank = TeamRanksSql.grantRankNow(sql, due.teamId, due.repoId);
  if (rank > 0) {
    // Fewer at a time where some are written again: those read every place their person has.
    const people = TeamRanksSql.peopleOf(
      sql,
      due.teamId,
      due.after,
      RAISE_PAGE,
    );
    const named = TeamRanksSql.naming(sql, due.teamId, due.repoId, people);
    const page = named.size > 0 ? people.slice(0, REFRESH_PAGE) : people;
    const raises: TeamRanksSql.Raise[] = [];
    for (const accountId of page)
      if (named.has(accountId))
        TeamRanksSql.refresh(sql, accountId, due.repoId);
      else raises.push({ accountId, repoId: due.repoId, rank });
    TeamRanksSql.raise(sql, due.teamId, raises);
    return page.length < people.length || people.length === RAISE_PAGE
      ? page.at(-1)
      : undefined;
  }
  const accounts = TeamRanksSql.rowsOfGrant(
    sql,
    due.teamId,
    due.repoId,
    due.after,
    REFRESH_PAGE,
  );
  for (const accountId of accounts)
    TeamRanksSql.refresh(sql, accountId, due.repoId);
  return accounts.length === REFRESH_PAGE ? accounts.at(-1) : undefined;
}

export type { TeamRanksMessage as Message };
export { queueIfDue, RAISE_PAGE, REFRESH_PAGE, step };
