// The files in Git LFS that a copy's project names and aren't here yet (migrations/github-import/0008-files.sql).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as GithubImport from "./github-import.ts";

/** How many are named of those that didn't come. */
const NAMES = 3;

interface File {
  readonly oid: string;
  readonly bytes: number;
  /** The default branch shows it. */
  readonly today: boolean;
  /** How often it was begun. */
  readonly tries: number;
}

/** All that the code names, the first `today` of them the default branch's; `paths` is where it has as many of those. */
function putAll(
  sql: SqlStorage,
  named: readonly (readonly [oid: string, bytes: number])[],
  today: number,
  paths: readonly string[],
): void {
  sql.exec("DELETE FROM github_files");
  named.forEach(([oid, bytes], n) => {
    sql.exec(
      "INSERT INTO github_files (n, oid, bytes, today, path) VALUES (?, ?, ?, ?, ?)",
      n,
      oid,
      bytes,
      n < today ? 1 : 0,
      n < today && paths[n] !== "" ? (paths[n] ?? null) : null,
    );
  });
}

/** Up to `limit` to ask for next: today's first, and `older` ones only where somebody asked. */
const next = (sql: SqlStorage, older: boolean, limit: number): File[] =>
  sql
    .exec<{ oid: string; bytes: number; today: number; tries: number }>(
      "SELECT oid, bytes, today, tries FROM github_files WHERE why IS NULL AND today >= ? ORDER BY today DESC, tries, n LIMIT ?",
      older ? 0 : 1,
      limit,
    )
    .toArray()
    .map((r) => ({ ...r, today: r.today === 1 }));

/** Whether it's still to be asked for: `older` ones are only where somebody asked. */
const isToCome = (sql: SqlStorage, oid: string, older: boolean): boolean =>
  sql
    .exec(
      "SELECT 1 FROM github_files WHERE oid = ? AND why IS NULL AND today >= ?",
      oid,
      older ? 0 : 1,
    )
    .toArray().length > 0;

const remove = (sql: SqlStorage, oid: string): void => {
  sql.exec("DELETE FROM github_files WHERE oid = ?", oid);
};

/** It's begun once more. */
const begun = (sql: SqlStorage, oid: string): void => {
  sql.exec("UPDATE github_files SET tries = tries + 1 WHERE oid = ?", oid);
};

const leave = (
  sql: SqlStorage,
  oid: string,
  why: GithubImport.FilesLeft,
): void => {
  sql.exec("UPDATE github_files SET why = ? WHERE oid = ?", why, oid);
};

/** All still to be asked for, of at least `bytes`, left for `why`: how many. */
function leaveRest(
  sql: SqlStorage,
  why: GithubImport.FilesLeft,
  older: boolean,
  bytes: number,
): { readonly today: number; readonly older: number } {
  const rest = sql
    .exec<{ today: number }>(
      "UPDATE github_files SET why = ? WHERE why IS NULL AND today >= ? AND bytes >= ? RETURNING today",
      why,
      older ? 0 : 1,
      bytes,
    )
    .toArray();
  const today = rest.filter((r) => r.today === 1).length;
  return { today, older: rest.length - today };
}

/** Those left for one of `whys` are to be asked for again, and what was begun counts from nothing: how many. */
const askAgain = (
  sql: SqlStorage,
  whys: readonly GithubImport.FilesLeft[],
): number =>
  whys.reduce(
    (n, why) =>
      n +
      sql
        .exec(
          "UPDATE github_files SET why = NULL, tries = 0 WHERE why = ? RETURNING n",
          why,
        )
        .toArray().length,
    sql
      .exec(
        "UPDATE github_files SET tries = 0 WHERE tries > 0 AND why IS NULL RETURNING n",
      )
      .toArray().length,
  );

/** Where the default branch has the first few that didn't come. */
const names = (sql: SqlStorage): string[] =>
  sql
    .exec<{ path: string }>(
      "SELECT path FROM github_files WHERE why IS NOT NULL AND path IS NOT NULL ORDER BY n LIMIT ?",
      NAMES,
    )
    .toArray()
    .map((r) => r.path);

export type { File };
export {
  askAgain,
  begun,
  isToCome,
  leave,
  leaveRest,
  names,
  next,
  putAll,
  remove,
};
