// A Project's export's own SQL (projects-export.ts): the list of repositories kept beside the
// snapshot, and when the open one ends. The snapshot itself is export/export-sql.ts's.
import type { SqlStorage } from "@cloudflare/workers-types";
import { hasTable } from "@githost/lib/migrate";
import * as ExportSql from "../export/export-sql.ts";

/** The list of the repositories an export's rows name, as a table of it. */
const REPOSITORIES = "repositories";

/** The repositories the rows name, and those the Project is linked to, kept with the snapshot: how many. */
function copyRepositories(sql: SqlStorage, linked: readonly number[]): number {
  const t = ExportSql.copied(REPOSITORIES);
  sql.exec(
    `CREATE TABLE ${t} (repo_id INTEGER PRIMARY KEY, linked INTEGER NOT NULL)`,
  );
  sql.exec(
    `INSERT INTO ${t} (repo_id, linked) SELECT value, 1 FROM json_each(?)`,
    JSON.stringify(linked),
  );
  sql.exec(
    `INSERT OR IGNORE INTO ${t} (repo_id, linked)
     SELECT repo_id, 0 FROM items WHERE repo_id IS NOT NULL`,
  );
  return sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${t}`).one().n;
}

/** The list of the organization's teams an export's `team_collaborators` names, as a table of it. */
const TEAMS = "teams";

/**
 * The teams the Project gives a role, kept with the snapshot: how many. At most the Project's
 * MAX_TEAM_COLLABORATORS, so a page of them is the list. None where the table isn't there yet.
 */
function copyTeams(sql: SqlStorage): number {
  const t = ExportSql.copied(TEAMS);
  sql.exec(`CREATE TABLE ${t} (team_id INTEGER PRIMARY KEY)`);
  if (hasTable(sql, "team_collaborators"))
    sql.exec(
      `INSERT INTO ${t} (team_id) SELECT team_id FROM team_collaborators`,
    );
  return sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${t}`).one().n;
}

/** A page of the list copyTeams kept, after team `after`. */
const selectTeams = (sql: SqlStorage, after: number, limit: number): number[] =>
  sql
    .exec<{ team_id: number }>(
      `SELECT team_id FROM ${ExportSql.copied(TEAMS)} WHERE team_id > ? ORDER BY team_id LIMIT ?`,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.team_id);

/** A page of the list copyRepositories kept, after repository `after`. */
function selectRepositories(
  sql: SqlStorage,
  after: number,
  limit: number,
): { readonly repoId: number; readonly linked: number }[] {
  return sql
    .exec<{ repo_id: number; linked: number }>(
      `SELECT repo_id, linked FROM ${ExportSql.copied(REPOSITORIES)} WHERE repo_id > ? ORDER BY repo_id LIMIT ?`,
      after,
      limit,
    )
    .toArray()
    .map((r) => ({ repoId: r.repo_id, linked: r.linked }));
}

/** Until when the open snapshot is held; undefined when none is open. */
const heldUntil = (sql: SqlStorage): number | undefined =>
  sql.exec<{ until: number }>("SELECT until FROM exports").toArray()[0]?.until;

export {
  REPOSITORIES,
  TEAMS,
  copyRepositories,
  copyTeams,
  heldUntil,
  selectRepositories,
  selectTeams,
};
