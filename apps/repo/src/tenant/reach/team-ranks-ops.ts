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

/** Rows raised at a time, each a write of its key: a page of a team's grants, or of its people. */
const RAISE_PAGE = 50;
/** Rows written again at a time from a person's places, each reading every place they have. */
const REFRESH_PAGE = 10;
/**
 * What a step does before it leaves the rest to the next: a change looked at counts 1, a row raised
 * 1, a row written again 5. A deleted team notes a change for each of its people, most with little
 * to do, so a step takes many of those. The last page may pass this, by a page at most.
 */
const STEP_WORK = 50;
const REFRESH_WORK = 5;

/** A page of a change: where its walk goes on from (undefined: it's done), and what it cost. */
interface Page {
  readonly next: number | undefined;
  readonly work: number;
}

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
 * `reach/team-ranks`: the changes noted, by their key, a page of one at a time until STEP_WORK is done.
 * - A place that stands: its team's grants raise the person's rows. One that doesn't: the person's
 *   rows naming the team are written again from what they hold now.
 * - A grant that stands: its team's people's rows there are raised, and those naming it above
 *   what it gives now written again (it dropped). One that doesn't: the rows naming it are written again.
 * Queued again while any change waits.
 */
function step(context: Tenant.Context, now: number): void {
  const { sql } = context;
  for (let work = 0; work < STEP_WORK;) {
    const due = TeamRanksSql.firstDue(sql);
    if (due === undefined) return;
    const page = due.repoId === 0 ? placePage(sql, due) : grantPage(sql, due);
    if (page.next === undefined) TeamRanksSql.deleteDue(sql, due);
    else TeamRanksSql.setDueAfter(sql, due, page.next);
    work += 1 + page.work;
  }
  queueIfDue(context, now);
}

/** A page of a place's walk, by repository. */
function placePage(sql: Tenant.Context["sql"], due: TeamRanksSql.Due): Page {
  const { teamId, accountId, after } = due;
  if (TeamRanksSql.placeStandsNow(sql, teamId, accountId)) {
    const grants = TeamRanksSql.grantsOf(sql, teamId, after, RAISE_PAGE);
    TeamRanksSql.raise(
      sql,
      teamId,
      grants.map(({ repoId, rank }) => ({ accountId, repoId, rank })),
    );
    return {
      next: grants.length === RAISE_PAGE ? grants.at(-1)?.repoId : undefined,
      work: grants.length,
    };
  }
  const repos = TeamRanksSql.rowsOfPlace(
    sql,
    teamId,
    accountId,
    after,
    REFRESH_PAGE,
  );
  for (const repoId of repos) TeamRanksSql.refresh(sql, accountId, repoId);
  return {
    next: repos.length === REFRESH_PAGE ? repos.at(-1) : undefined,
    work: repos.length * REFRESH_WORK,
  };
}

/** A page of a grant's walk, by person. */
function grantPage(sql: Tenant.Context["sql"], due: TeamRanksSql.Due): Page {
  const { teamId, repoId, after } = due;
  const rank = TeamRanksSql.grantRankNow(sql, teamId, repoId);
  if (rank === 0) {
    const accounts = TeamRanksSql.rowsOfGrant(
      sql,
      teamId,
      repoId,
      after,
      REFRESH_PAGE,
    );
    for (const id of accounts) TeamRanksSql.refresh(sql, id, repoId);
    return {
      next: accounts.length === REFRESH_PAGE ? accounts.at(-1) : undefined,
      work: accounts.length * REFRESH_WORK,
    };
  }
  const people = TeamRanksSql.peopleOf(sql, teamId, after, RAISE_PAGE);
  const above = TeamRanksSql.namingAbove(sql, teamId, repoId, rank, people);
  // Fewer at a time where some are written again: those read every place their person has.
  const page = above.size > 0 ? people.slice(0, REFRESH_PAGE) : people;
  const raises: TeamRanksSql.Raise[] = [];
  let work = 0;
  for (const accountId of page)
    if (above.has(accountId)) {
      TeamRanksSql.refresh(sql, accountId, repoId);
      work += REFRESH_WORK;
    } else {
      raises.push({ accountId, repoId, rank });
      work += 1;
    }
  TeamRanksSql.raise(sql, teamId, raises);
  return {
    next:
      page.length < people.length || people.length === RAISE_PAGE
        ? page.at(-1)
        : undefined,
    work,
  };
}

export type { TeamRanksMessage as Message };
export { queueIfDue, step };
