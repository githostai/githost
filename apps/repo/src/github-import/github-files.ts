// The files of a copy's project that GitHub keeps in Git LFS (githost#1193), as the copy's row keeps how far they are.
// github-files-ops.ts brings them.
import type * as GithubImport from "./github-import.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as GithubFilesSql from "./github-files-sql.ts";
import * as GithubImportSql from "./github-import-sql.ts";

/** As the row has it: what's shown, and how the next step goes. */
interface GithubFilesKept extends GithubImport.Files {
  /** How many the next step asks for at most. */
  readonly most: number;
  /** Steps in a row that GitHub's trouble gave nothing for, and that it asked to wait in. */
  readonly failed: number;
  readonly waited: number;
  /** The next step first has those that could come now asked for again: up to 10,000 rows, which no request writes. */
  readonly again: boolean;
  /** The files of the step under way, which room is held for. */
  readonly begun: readonly string[];
}

/** Those that asking again could bring. */
const RETRIED: readonly GithubImport.FilesLeft[] = [
  "refused",
  "allowance",
  "no-room",
  "trouble",
];

/** Our own JSON, read back as written. */
const keptOf = (
  row: Pick<GithubImportSql.Row, "files">,
): GithubFilesKept | undefined =>
  row.files === null ? undefined : (JSON.parse(row.files) as GithubFilesKept);

/** What anybody who sees the copy is told. Its names are the default branch's paths, for whoever `mayRead` the code. */
function shownOf(
  row: Pick<GithubImportSql.Row, "files">,
  mayRead: boolean,
): GithubImport.Files | undefined {
  const kept = keptOf(row);
  if (kept === undefined) return undefined;
  const { state, today, older, stepAt, left, names } = kept;
  return { state, today, older, stepAt, left, names: mayRead ? names : [] };
}

/**
 * Whether going on could bring more of them. "coming" in a copy that's done: a release from before they came finished it,
 * with these still to come. Else some that didn't come might now, or `older` ones nobody asked for yet.
 */
const canGoOn = (kept: GithubFilesKept, older: boolean): boolean =>
  kept.state === "coming" ||
  RETRIED.some((why) => kept.left[why] !== undefined) ||
  (older && !kept.older.wanted && kept.older.files > 0);

/** Whether a file that isn't here is to come from GitHub, with the copy that's running. */
function comingOf(sql: SqlStorage): (oid: string) => boolean {
  const row = GithubImportSql.select(sql);
  const kept = row?.state === "running" ? keptOf(row) : undefined;
  return kept?.state === "coming"
    ? (oid) => GithubFilesSql.isToCome(sql, oid, kept.older.wanted)
    : () => false;
}

export type { GithubFilesKept as Kept };
export { canGoOn, comingOf, keptOf, RETRIED, shownOf };
