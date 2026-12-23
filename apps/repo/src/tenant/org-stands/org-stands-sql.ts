// The org-stands aspect's DO SQL: the repositories an organization's deletion is told to.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "../../repo/repo.ts";

/** The listed repositories after `after`, by id, public ones too: a page is this many rows whatever they are. */
function selectRepos(
  sql: SqlStorage,
  after: number,
  limit: number,
): { readonly id: number; readonly visibility: Repo.Visibility }[] {
  return sql
    .exec<{ id: number; visibility: Repo.Visibility }>(
      "SELECT repo_id AS id, visibility FROM repos WHERE repo_id > ? ORDER BY repo_id LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

export { selectRepos };
