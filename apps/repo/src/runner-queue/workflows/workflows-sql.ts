// The workflows aspect's storage (githost#463): the repositories a computer takes workflow jobs for.
// Only this module writes them. Its
// migration (workflows/0001-tables.sql) adds columns to the runner row too, so it's applied with the
// runner's (runner-queue-sql.ts); the row's report columns are written by RunnerSql.seen.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as RunnerQueue from "../runner-queue.ts";

type RepoRow = {
  readonly repoId: number;
  readonly fullName: string;
  readonly offeredBy: number;
  readonly offeredAt: number;
};

const COLUMNS =
  "repo_id AS repoId, full_name AS fullName, offered_by AS offeredBy, offered_at AS offeredAt";

/** Every repository offered, by name: at most MAX_WORKFLOW_REPOS. */
function selectRepos(sql: SqlStorage): RunnerQueue.WorkflowRepo[] {
  return sql
    .exec<RepoRow>(
      "SELECT " + COLUMNS + " FROM workflow_repos ORDER BY full_name, repo_id",
    )
    .toArray();
}

function selectRepo(
  sql: SqlStorage,
  repoId: number,
): RunnerQueue.WorkflowRepo | undefined {
  const row = sql
    .exec<RepoRow>(
      "SELECT " + COLUMNS + " FROM workflow_repos WHERE repo_id = ?",
      repoId,
    )
    .toArray()[0];
  return row;
}

function countRepos(sql: SqlStorage): number {
  return sql
    .exec<{ readonly n: number }>("SELECT count(*) AS n FROM workflow_repos")
    .one().n;
}

/** A repository offered, or its offer changed: who said so last, and when. */
function upsertRepo(
  sql: SqlStorage,
  repo: RunnerQueue.WorkflowRepo,
): RunnerQueue.WorkflowRepo {
  return sql
    .exec<RepoRow>(
      "INSERT INTO workflow_repos (repo_id, full_name, offered_by, offered_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (repo_id) DO UPDATE SET full_name = excluded.full_name, " +
        "offered_by = excluded.offered_by, offered_at = excluded.offered_at RETURNING " +
        COLUMNS,
      repo.repoId,
      repo.fullName,
      repo.offeredBy,
      repo.offeredAt,
    )
    .one();
}

/** A repository taken off; undefined when it wasn't on the list. */
function deleteRepo(
  sql: SqlStorage,
  repoId: number,
): RunnerQueue.WorkflowRepo | undefined {
  const row = sql
    .exec<RepoRow>(
      "DELETE FROM workflow_repos WHERE repo_id = ? RETURNING " + COLUMNS,
      repoId,
    )
    .toArray()[0];
  return row;
}

export { countRepos, deleteRepo, selectRepo, selectRepos, upsertRepo };
