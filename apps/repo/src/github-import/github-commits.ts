// The commits of a copy's pull requests that were closed or merged on GitHub (githost#1025), as the copy's row keeps how
// far they are. github-commits-ops.ts brings them.
import type * as GithubImport from "./github-import.ts";
import type * as GithubImportSql from "./github-import-sql.ts";

/** As the row has it: what's shown, and where it is in them. */
interface GithubCommitsKept extends GithubImport.Commits {
  /** Every pull request to this number was asked for, and came or was left. */
  readonly after: number;
  /** How many the next fetch asks for at most. */
  readonly most: number;
  /** Fetches in a row that GitHub's trouble or ours gave nothing for. */
  readonly failed: number;
  /** Fetches refused for something in them, over the whole copy. */
  readonly refused: number;
}

/** Our own JSON, read back as written. */
const keptOf = (
  row: Pick<GithubImportSql.Row, "commits">,
): GithubCommitsKept | undefined =>
  row.commits === null
    ? undefined
    : (JSON.parse(row.commits) as GithubCommitsKept);

/** What anybody who sees the copy is told. */
function shownOf(
  row: Pick<GithubImportSql.Row, "commits">,
): GithubImport.Commits | undefined {
  const kept = keptOf(row);
  if (kept === undefined) return undefined;
  const { state, came, left, bytes, why } = kept;
  return { state, came, left, bytes, why };
}

export type { GithubCommitsKept as Kept };
export { keptOf, shownOf };
