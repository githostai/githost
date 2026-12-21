// A Project's restore's own SQL (projects-restore.ts): what's staged until its commit, in `_r_*`
// tables made at the start, so no migration names them and none of it is the Project's. The rows'
// own staging is export/restore-sql.ts's.
import type { SqlStorage } from "@cloudflare/workers-types";
import { hasTable } from "@githost/lib/migrate";

const STAGING = [
  "_r_project",
  "_r_people",
  "_r_repos",
  "_r_teams",
  "_r_rows",
] as const;

function dropStaging(sql: SqlStorage): void {
  for (const t of STAGING) sql.exec(`DROP TABLE IF EXISTS ${t}`);
}

/** A restore begun: its staging, empty, and `body`, what start() keeps of it. */
function createStaging(
  sql: SqlStorage,
  id: string,
  body: string,
  until: number,
): void {
  dropStaging(sql);
  sql.exec(
    "CREATE TABLE _r_project (restore_id TEXT PRIMARY KEY, body TEXT NOT NULL, until INTEGER NOT NULL, phase TEXT NOT NULL DEFAULT 'staged')",
  );
  // `login` as the account has it here; `live` 0 for a retired agent, which holds no role.
  sql.exec(
    "CREATE TABLE _r_people (source INTEGER PRIMARY KEY, target INTEGER NOT NULL, login TEXT NOT NULL, live INTEGER NOT NULL)",
  );
  sql.exec(
    "CREATE TABLE _r_repos (source INTEGER PRIMARY KEY, target INTEGER NOT NULL, linked INTEGER NOT NULL)",
  );
  // An organization's team by its id in the export and here, found by its slug.
  sql.exec(
    "CREATE TABLE _r_teams (source INTEGER PRIMARY KEY, target INTEGER NOT NULL)",
  );
  sql.exec(
    "CREATE TABLE _r_rows (seq INTEGER PRIMARY KEY, tbl TEXT NOT NULL, cols TEXT NOT NULL, row TEXT NOT NULL)",
  );
  sql.exec(
    "INSERT INTO _r_project (restore_id, body, until) VALUES (?, ?, ?)",
    id,
    body,
    until,
  );
}

/** The restore in progress here, if any. */
function selectRestore(
  sql: SqlStorage,
):
  | { readonly id: string; readonly body: string; readonly until: number }
  | undefined {
  if (!hasTable(sql, "_r_project")) return undefined;
  return sql
    .exec<{ id: string; body: string; until: number }>(
      "SELECT restore_id AS id, body, until FROM _r_project",
    )
    .toArray()[0];
}

/**
 * Where a restore's commit stands: `staged` until its first call, `rows` while its rows go in, a page
 * a call, `done` once they're the Project's; undefined with no restore here. PRAGMA table_info reads a
 * row a column, none without the table: sqlite_master has no index to ask by name.
 */
type Phase = "staged" | "rows" | "done";

function phaseOf(sql: SqlStorage): Phase | undefined {
  if (sql.exec("PRAGMA table_info(_r_project)").toArray().length === 0)
    return undefined;
  const [row] = sql
    .exec<{ phase: string }>("SELECT phase FROM _r_project")
    .toArray();
  const phase = row?.phase;
  return phase === "staged" || phase === "rows" || phase === "done"
    ? phase
    : undefined;
}

function setPhase(sql: SqlStorage, phase: Phase): void {
  sql.exec("UPDATE _r_project SET phase = ?", phase);
}

/** Whether rows may still be staged: not once the restore is committed (dropRows). */
const staging = (sql: SqlStorage): boolean => hasTable(sql, "_r_rows");

/** Committed: the rows are the Project's. The repositories stay, to be told. */
function dropRows(sql: SqlStorage): void {
  sql.exec("DROP TABLE _r_rows");
  sql.exec("DROP TABLE _r_people");
}

interface StagedPerson {
  readonly source: number;
  readonly target: number;
  /** As the account has it here. */
  readonly login: string;
  /** False for a retired agent, which holds no role. */
  readonly live: boolean;
}

function putPerson(sql: SqlStorage, p: StagedPerson): void {
  sql.exec(
    "INSERT OR REPLACE INTO _r_people (source, target, login, live) VALUES (?, ?, ?, ?)",
    p.source,
    p.target,
    p.login,
    p.live ? 1 : 0,
  );
}

const selectPeople = (sql: SqlStorage): StagedPerson[] =>
  sql
    .exec<{ source: number; target: number; login: string; live: number }>(
      "SELECT source, target, login, live FROM _r_people",
    )
    .toArray()
    .map((r) => ({ ...r, live: r.live === 1 }));

/** A repository of the export, its id there and here, and whether the Project is linked to it. */
interface StagedRepo {
  readonly source: number;
  readonly target: number;
  readonly linked: boolean;
}

function putRepo(sql: SqlStorage, r: StagedRepo): void {
  sql.exec(
    "INSERT OR REPLACE INTO _r_repos (source, target, linked) VALUES (?, ?, ?)",
    r.source,
    r.target,
    r.linked ? 1 : 0,
  );
}

/** Every repository staged, by its id here. */
const selectRepos = (sql: SqlStorage): StagedRepo[] =>
  sql
    .exec<{ source: number; target: number; linked: number }>(
      "SELECT source, target, linked FROM _r_repos ORDER BY target",
    )
    .toArray()
    .map((r) => ({ ...r, linked: r.linked === 1 }));

/** A team staged: its id in the export, and here. */
function putTeam(sql: SqlStorage, source: number, target: number): void {
  sql.exec(
    "INSERT OR REPLACE INTO _r_teams (source, target) VALUES (?, ?)",
    source,
    target,
  );
}

/** Every team staged: at most the Project's MAX_TEAM_COLLABORATORS. */
const selectTeams = (
  sql: SqlStorage,
): { readonly source: number; readonly target: number }[] =>
  sql
    .exec<{ source: number; target: number }>(
      "SELECT source, target FROM _r_teams",
    )
    .toArray();

/** Whether the Project was linked to the repository `target` here; undefined when it isn't staged. */
function selectLinked(sql: SqlStorage, target: number): boolean | undefined {
  const [row] = sql
    .exec<{ linked: number }>(
      "SELECT linked FROM _r_repos WHERE target = ?",
      target,
    )
    .toArray();
  return row === undefined ? undefined : row.linked === 1;
}

/** Every item of repository `repoId`'s, by number, with its Status option. */
function selectItemsOf(
  sql: SqlStorage,
  repoId: number,
): {
  readonly number: number;
  readonly itemId: number;
  readonly status: { readonly optionId: string; readonly name: string } | null;
}[] {
  return sql
    .exec<{
      number: number;
      item_id: number;
      option_id: string | null;
      name: string | null;
    }>(
      `SELECT i.number, i.item_id, o.option_id, o.name FROM items i
       LEFT JOIN fields f ON f.name_lc = 'status' AND f.data_type = 'SINGLE_SELECT'
       LEFT JOIN item_values v ON v.item_id = i.item_id AND v.field_id = f.field_id AND v.kind = 'option'
       LEFT JOIN field_options o ON o.field_id = f.field_id AND o.option_id = v.text
       WHERE i.repo_id = ? ORDER BY i.number`,
      repoId,
    )
    .toArray()
    .map((r) => ({
      number: r.number,
      itemId: r.item_id,
      status:
        r.option_id === null
          ? null
          : { optionId: r.option_id, name: r.name ?? "" },
    }));
}

export type { Phase };
export {
  createStaging,
  phaseOf,
  setPhase,
  dropRows,
  dropStaging,
  putPerson,
  putRepo,
  putTeam,
  selectItemsOf,
  selectLinked,
  selectPeople,
  selectRepos,
  selectRestore,
  selectTeams,
  staging,
};
