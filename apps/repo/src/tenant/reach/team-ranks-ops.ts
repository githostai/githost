// Keeping team_ranks caught up (githost/githost#629): reach/team-ranks walks each change a page a
// step. What a step writes reads the places and grants as they stand when it runs, never as they were
// when the change was noted, so changes in any order come to the same rows. Until a step reaches a
// row that a removal or a lower grant overtook, a read works that one out from the places themselves
// (ReachSql's `member` term), so a removal is exact from its act. An addition past the rows raised in
// its act (ReachSql.raiseRanks) shows a step late.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Tenant from "../tenant.ts";
import * as TeamRanksSql from "./team-ranks-sql.ts";

interface TeamRanksMessage {
  readonly type: "reach/team-ranks";
}

/** Rows raised at a time, each a write of its key: a page of a team's grants, or of its people. */
const RAISE_PAGE = 50;
/** Rows written again at a time, at most: each reads its person's places, a page a call. */
const REFRESH_PAGE = 10;
/**
 * What a step does before it leaves the rest to the next: a change looked at counts 1, a row raised 1,
 * and a row written again 1 for every READS_A_WORK rows it read, so someone on many teams takes more
 * steps, never a longer one. A deleted team notes a change for each of its people, most with little to
 * do, so a step takes many of those. The last page of raises may pass this by a page, and the last row
 * written again by one page of its person's places (TeamRanksSql.refresh's PLACES_PAGE), however many
 * teams they're on (githost#685).
 */
const STEP_WORK = 50;
const READS_A_WORK = 10;

/**
 * Rows written again in order, by `refresh`, until `left` work is done: the last one done, whether that
 * leaves any of `keys` (or one half done, which the next step carries on), and the work.
 */
function refreshed(
  keys: readonly number[],
  left: number,
  refresh: (key: number) => TeamRanksSql.Refreshed,
): {
  readonly last: number | undefined;
  readonly cut: boolean;
  readonly work: number;
} {
  let work = 0;
  let last: number | undefined;
  for (const key of keys) {
    if (work >= left) return { last, cut: true, work };
    const r = refresh(key);
    work += Math.ceil(r.read / READS_A_WORK);
    if (!r.done) return { last, cut: true, work };
    last = key;
  }
  return { last, cut: false, work };
}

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
    const page =
      due.repoId === 0
        ? placePage(sql, due, STEP_WORK - work)
        : grantPage(sql, due, STEP_WORK - work);
    if (page.next === undefined) TeamRanksSql.deleteDue(sql, due);
    else TeamRanksSql.setDueAfter(sql, due, page.next);
    work += 1 + page.work;
  }
  queueIfDue(context, now);
}

/** A page of a place's walk, by repository, writing again no more than `left` work's rows. */
function placePage(
  sql: Tenant.Context["sql"],
  due: TeamRanksSql.Due,
  left: number,
): Page {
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
  const done = refreshed(repos, left, (repoId) =>
    TeamRanksSql.refresh(sql, accountId, repoId),
  );
  return {
    // Cut at its first row (half done), it goes on from where it was.
    next: done.cut
      ? (done.last ?? after)
      : repos.length === REFRESH_PAGE
        ? done.last
        : undefined,
    work: done.work,
  };
}

/** A page of a grant's walk, by person, writing again no more than `left` work's rows. */
function grantPage(
  sql: Tenant.Context["sql"],
  due: TeamRanksSql.Due,
  left: number,
): Page {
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
    const done = refreshed(accounts, left, (id) =>
      TeamRanksSql.refresh(sql, id, repoId),
    );
    return {
      next: done.cut
        ? (done.last ?? after)
        : accounts.length === REFRESH_PAGE
          ? done.last
          : undefined,
      work: done.work,
    };
  }
  const people = TeamRanksSql.peopleOf(sql, teamId, after, RAISE_PAGE);
  const above = TeamRanksSql.namingAbove(sql, teamId, repoId, rank, people);
  const raises: TeamRanksSql.Raise[] = [];
  let work = 0;
  let last: number | undefined;
  let cut = false;
  for (const accountId of people) {
    if (above.has(accountId)) {
      // Each of these reads its person's places, a page a call, so they end the page once `left` is done,
      // or at one half done, which the next step carries on.
      if (work >= left) {
        cut = true;
        break;
      }
      const r = TeamRanksSql.refresh(sql, accountId, repoId);
      work += Math.ceil(r.read / READS_A_WORK);
      if (!r.done) {
        cut = true;
        break;
      }
    } else {
      raises.push({ accountId, repoId, rank });
      work += 1;
    }
    last = accountId;
  }
  TeamRanksSql.raise(sql, teamId, raises);
  return {
    next: cut
      ? (last ?? after)
      : last !== people.at(-1) || people.length === RAISE_PAGE
        ? last
        : undefined,
    work,
  };
}

export type { TeamRanksMessage as Message };
export { queueIfDue, step };
