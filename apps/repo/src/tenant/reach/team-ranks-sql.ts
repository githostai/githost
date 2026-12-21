// team_ranks (reach 0033, githost/githost#629): the best role each person's teams give them on each
// repository, and a team that gives it, so a rank through teams reads one row however many teams the
// person is on. ReachSql's `member` term takes a row while its team's place and grant stand and give that much,
// and works the role out from the places otherwise, so it never gives more than the teams do. Only an
// addition the queue hasn't reached yet can show less. Triggers note each change of a place or a grant in team_ranks_due,
// in its act; reach/team-ranks (TeamRanksOps.step) walks one a page at a time.
import type { SqlStorage } from "@cloudflare/workers-types";
import { AGENT_IDS } from "@githost/directory/read";
import { placeStands, roleRank } from "./reach-sql.ts";

/** A change of a place (`repoId` 0) or of a grant (`accountId` 0) that team_ranks hasn't caught up with. */
type Due = {
  readonly teamId: number;
  readonly accountId: number;
  readonly repoId: number;
  /** Where its walk goes on from: a repository for a place, a person for a grant. */
  readonly after: number;
};

/** The first change noted, if any (the due table's key, one read). */
function firstDue(sql: SqlStorage): Due | undefined {
  return sql
    .exec<Due>(
      "SELECT team_id AS teamId, account_id AS accountId, repo_id AS repoId, after " +
        "FROM team_ranks_due ORDER BY team_id, account_id, repo_id LIMIT 1",
    )
    .toArray()[0];
}

/** Whether any change waits. */
function anyDue(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM team_ranks_due LIMIT 1").toArray().length > 0;
}

/** A change's walk goes on from `after`. */
function setDueAfter(sql: SqlStorage, due: Due, after: number): void {
  sql.exec(
    "UPDATE team_ranks_due SET after = ? WHERE team_id = ? AND account_id = ? AND repo_id = ?",
    after,
    due.teamId,
    due.accountId,
    due.repoId,
  );
}

/** A change is caught up with. */
function deleteDue(sql: SqlStorage, due: Due): void {
  sql.exec(
    "DELETE FROM team_ranks_due WHERE team_id = ? AND account_id = ? AND repo_id = ?",
    due.teamId,
    due.accountId,
    due.repoId,
  );
}

/** Whether a person's place on a team gives anything now (its team exists; no leaving mark took it). */
function placeStandsNow(
  sql: SqlStorage,
  teamId: number,
  accountId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM team_members tm WHERE tm.team_id = ? AND tm.account_id = ? AND " +
          placeStands("tm"),
        teamId,
        accountId,
      )
      .toArray().length > 0
  );
}

/** A team's grant's rank on a repository now; 0 where it has none, or the team is gone. */
function grantRankNow(sql: SqlStorage, teamId: number, repoId: number): number {
  return (
    sql
      .exec<{ readonly rank: number }>(
        "SELECT " +
          roleRank("g.role") +
          " AS rank FROM team_grants g JOIN teams t ON t.team_id = g.team_id " +
          "WHERE g.team_id = ? AND g.repo_id = ?",
        teamId,
        repoId,
      )
      .toArray()[0]?.rank ?? 0
  );
}

/** Rows as (account, repository, rank, team), raised where `rank` is more than a row holds. */
type Raise = {
  readonly accountId: number;
  readonly repoId: number;
  readonly rank: number;
};

/** Each of `raises` through `teamId`, written where it's more than the row there holds (or there's none). */
function raise(
  sql: SqlStorage,
  teamId: number,
  raises: readonly Raise[],
): void {
  if (raises.length === 0) return;
  sql.exec(
    "INSERT INTO team_ranks (account_id, repo_id, rank, team_id) " +
      "SELECT json_extract(value, '$.accountId'), json_extract(value, '$.repoId'), " +
      "json_extract(value, '$.rank'), ? FROM json_each(?) WHERE json_extract(value, '$.rank') > 0 " +
      "ON CONFLICT (account_id, repo_id) DO UPDATE SET rank = excluded.rank, team_id = excluded.team_id " +
      "WHERE excluded.rank > team_ranks.rank",
    teamId,
    JSON.stringify(raises),
  );
}

/** A page of a team's grants past `after`, by repository, with their ranks. */
function grantsOf(
  sql: SqlStorage,
  teamId: number,
  after: number,
  limit: number,
): { readonly repoId: number; readonly rank: number }[] {
  return sql
    .exec<{ readonly repoId: number; readonly rank: number }>(
      "SELECT g.repo_id AS repoId, " +
        roleRank("g.role") +
        " AS rank FROM team_grants g INDEXED BY team_grants_team " +
        "WHERE g.team_id = ? AND g.repo_id > ? ORDER BY g.repo_id LIMIT ?",
      teamId,
      after,
      limit,
    )
    .toArray();
}

/** A page of a team's people (never an agent) past `after`, whose places stand. */
function peopleOf(
  sql: SqlStorage,
  teamId: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT tm.account_id AS accountId FROM team_members tm WHERE tm.team_id = ? AND tm.account_id > ? " +
        "AND tm.account_id < " +
        String(AGENT_IDS) +
        " AND " +
        placeStands("tm") +
        " ORDER BY tm.account_id LIMIT ?",
      teamId,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** A page of the repositories, past `after`, where a person's row names a team. */
function rowsOfPlace(
  sql: SqlStorage,
  teamId: number,
  accountId: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly repoId: number }>(
      "SELECT repo_id AS repoId FROM team_ranks INDEXED BY team_ranks_team " +
        "WHERE team_id = ? AND account_id = ? AND repo_id > ? ORDER BY repo_id LIMIT ?",
      teamId,
      accountId,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.repoId);
}

/** A page of the people, past `after`, whose row on a repository names a team. */
function rowsOfGrant(
  sql: SqlStorage,
  teamId: number,
  repoId: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT account_id AS accountId FROM team_ranks INDEXED BY team_ranks_repo " +
        "WHERE repo_id = ? AND team_id = ? AND account_id > ? ORDER BY account_id LIMIT ?",
      repoId,
      teamId,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/**
 * Of `accountIds`, those whose row on a repository names a team at more than `rank`, which the team
 * gives there now: another of their teams may give more (each a read of the row's key).
 */
function namingAbove(
  sql: SqlStorage,
  teamId: number,
  repoId: number,
  rank: number,
  accountIds: readonly number[],
): Set<number> {
  if (accountIds.length === 0) return new Set();
  return new Set(
    sql
      .exec<{ readonly accountId: number }>(
        "SELECT tr.account_id AS accountId FROM json_each(?) j " +
          "JOIN team_ranks tr ON tr.account_id = j.value AND tr.repo_id = ? WHERE tr.team_id = ? AND tr.rank > ?",
        JSON.stringify(accountIds),
        repoId,
        teamId,
        rank,
      )
      .toArray()
      .map((r) => r.accountId),
  );
}

/** A person's team places a refresh reads at a time: each is a seek of its team's grant there. */
const PLACES_PAGE = 25;

/** What a refresh read, and whether it wrote the row (or must be asked again to carry on). */
interface Refreshed {
  readonly read: number;
  readonly done: boolean;
}

/**
 * A person's row on a repository written again from their places now: the best grant through a place
 * that stands, or no row. Reads PLACES_PAGE of the person's places at a time, by team, keeping where it
 * got to and the best so far in team_ranks_refreshing, so a person on many teams takes more calls and
 * never a longer one (githost#685). The row is written once the last page is read. A change to the
 * person's places or the repository's grants starts it again (reach/0036's trigger), and a read takes
 * the row only while the team it names still gives that much, so a stale best never gives more.
 */
function refresh(
  sql: SqlStorage,
  accountId: number,
  repoId: number,
): Refreshed {
  const was = sql.exec<{
    readonly after: number;
    readonly rank: number;
    readonly teamId: number | null;
  }>(
    "SELECT after_team AS after, rank, team_id AS teamId FROM team_ranks_refreshing WHERE account_id = ? AND repo_id = ?",
    accountId,
    repoId,
  );
  const kept = was.toArray()[0];
  const from = kept ?? { after: 0, rank: 0, teamId: null };
  const page = sql.exec<{ readonly teamId: number }>(
    "SELECT team_id AS teamId FROM team_members WHERE account_id = ? AND team_id > ? ORDER BY team_id LIMIT ?",
    accountId,
    from.after,
    PLACES_PAGE,
  );
  const ids = page.toArray().map((r) => r.teamId);
  const last = ids.at(-1);
  let read = was.rowsRead + page.rowsRead;
  let best = { rank: from.rank, teamId: from.teamId };
  if (last !== undefined) {
    const found = sql.exec<{
      readonly rank: number | null;
      readonly teamId: number | null;
    }>(
      // With MAX, SQLite takes the bare team_id from the row that holds it.
      "SELECT MAX(" +
        roleRank("g.role") +
        ") AS rank, g.team_id AS teamId FROM team_members tm " +
        "JOIN team_grants g ON g.team_id = tm.team_id AND g.repo_id = ? " +
        "WHERE tm.account_id = ? AND tm.team_id > ? AND tm.team_id <= ? AND " +
        placeStands("tm"),
      repoId,
      accountId,
      from.after,
      last,
    );
    const here = found.one();
    read += found.rowsRead;
    if (here.rank !== null && here.teamId !== null && here.rank > best.rank)
      best = { rank: here.rank, teamId: here.teamId };
  }
  if (last !== undefined && ids.length === PLACES_PAGE) {
    const saved = sql.exec(
      "INSERT INTO team_ranks_refreshing (account_id, repo_id, after_team, rank, team_id) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id, repo_id) DO UPDATE SET after_team = excluded.after_team, rank = excluded.rank, team_id = excluded.team_id",
      accountId,
      repoId,
      last,
      best.rank,
      best.teamId,
    );
    return { read: read + saved.rowsRead, done: false };
  }
  const wrote =
    best.rank === 0 || best.teamId === null
      ? sql.exec(
          "DELETE FROM team_ranks WHERE account_id = ? AND repo_id = ?",
          accountId,
          repoId,
        )
      : sql.exec(
          "INSERT INTO team_ranks (account_id, repo_id, rank, team_id) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT (account_id, repo_id) DO UPDATE SET rank = excluded.rank, team_id = excluded.team_id",
          accountId,
          repoId,
          best.rank,
          best.teamId,
        );
  read += wrote.rowsRead;
  if (kept !== undefined)
    read += sql.exec(
      "DELETE FROM team_ranks_refreshing WHERE account_id = ? AND repo_id = ?",
      accountId,
      repoId,
    ).rowsRead;
  return { read, done: true };
}

export type { Due, Raise, Refreshed };
export {
  anyDue,
  deleteDue,
  firstDue,
  grantRankNow,
  grantsOf,
  namingAbove,
  peopleOf,
  placeStandsNow,
  raise,
  refresh,
  rowsOfGrant,
  rowsOfPlace,
  setDueAfter,
};
