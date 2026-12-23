// What only a codespace has, saved before it's deleted for its age (codespace-last-ops.ts): where that stands, and the
// downloads it made, which outlast the codespace.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CodespaceSql from "./codespace-sql.ts";
import type * as Codespace from "./codespace.ts";

type Last = {
  readonly codespaceId: string;
  readonly id: string;
  readonly dueAt: number;
  readonly askedUntil: number | null;
  readonly closingUntil: number | null;
  readonly doneAt: number | null;
  readonly failedAt: number | null;
  /** How many tries weren't whole. */
  readonly tries: number;
};

const LAST =
  "codespaceId, id, dueAt, askedUntil, closingUntil, doneAt, failedAt, tries";

/** The next whose save is due, which this says has begun. */
function takeDue(sql: SqlStorage, now: number): Codespace.Val | undefined {
  const row = sql
    .exec<{ readonly id: string }>(
      "SELECT id FROM Codespace WHERE lastAt IS NOT NULL AND lastAt <= ? ORDER BY lastAt LIMIT 1",
      now,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  sql.exec("UPDATE Codespace SET lastAt = NULL WHERE id = ?", row.id);
  return CodespaceSql.selectById(sql, row.id);
}

/** Begin one, in place of any before. */
function insert(
  sql: SqlStorage,
  codespaceId: string,
  id: string,
  dueAt: number,
): void {
  sql.exec(
    "INSERT OR REPLACE INTO CodespaceLast (codespaceId, id, dueAt) VALUES (?, ?, ?)",
    codespaceId,
    id,
    dueAt,
  );
}

function select(sql: SqlStorage, id: string): Last | undefined {
  return sql
    .exec<Last>(`SELECT ${LAST} FROM CodespaceLast WHERE id = ?`, id)
    .toArray()[0];
}

function selectOf(sql: SqlStorage, codespaceId: string): Last | undefined {
  return sql
    .exec<Last>(
      `SELECT ${LAST} FROM CodespaceLast WHERE codespaceId = ?`,
      codespaceId,
    )
    .toArray()[0];
}

/** Its machine is asked for: until `until` it's up for this alone. */
function setAsked(sql: SqlStorage, id: string, until: number): void {
  sql.exec(
    "UPDATE CodespaceLast SET askedUntil = ?, closingUntil = NULL WHERE id = ?",
    until,
    id,
  );
}

/** Its machine is asked for no more: until `closing`, or it says it's down, what it says is that one's. */
function setClosing(sql: SqlStorage, id: string, closing: number): void {
  sql.exec(
    "UPDATE CodespaceLast SET askedUntil = NULL, closingUntil = ? WHERE id = ?",
    closing,
    id,
  );
}

function setClosed(sql: SqlStorage, id: string): void {
  sql.exec("UPDATE CodespaceLast SET closingUntil = NULL WHERE id = ?", id);
}

function setDone(sql: SqlStorage, id: string, now: number): void {
  sql.exec("UPDATE CodespaceLast SET doneAt = ? WHERE id = ?", now, id);
}

function setFailed(
  sql: SqlStorage,
  id: string,
  why: string,
  now: number,
): void {
  sql.exec(
    "UPDATE CodespaceLast SET failed = ?, failedAt = ?, tries = tries + 1 WHERE id = ?",
    why,
    now,
    id,
  );
}

function remove(sql: SqlStorage, codespaceId: string): void {
  sql.exec("DELETE FROM CodespaceLast WHERE codespaceId = ?", codespaceId);
}

type DownloadRow = {
  readonly filesOnly: number;
  readonly id: number;
  readonly runner: string;
  readonly codespace: string;
  readonly name: string;
  readonly bytes: number;
  readonly files: number;
  readonly commits: number;
  readonly missing: number;
  readonly path: string | null;
  readonly agent: string | null;
  readonly repository: string | null;
  readonly repoId: number | null;
  readonly repoOwnerId: number | null;
  readonly madeAt: number;
  readonly goesAt: number | null;
};

const DOWNLOAD =
  "id, runner, codespace, name, bytes, files, commits, missing, filesOnly, path, agent, repository, repoId, repoOwnerId, madeAt, goesAt";

const downloadOf = (row: DownloadRow): Codespace.Download => ({
  ...row,
  filesOnly: row.filesOnly === 1,
});

/** One as its machine sent it. Sent again, it's the newer one. */
function putDownload(
  sql: SqlStorage,
  d: Omit<Codespace.Download, "id" | "goesAt">,
): void {
  sql.exec(
    "INSERT OR REPLACE INTO CodespaceDownload (runner, codespace, name, bytes, files, commits, missing, filesOnly, path, agent, " +
      "repository, repoId, repoOwnerId, madeAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    d.runner,
    d.codespace,
    d.name,
    d.bytes,
    d.files,
    d.commits,
    d.missing,
    d.filesOnly ? 1 : 0,
    d.path,
    d.agent,
    d.repository,
    d.repoId,
    d.repoOwnerId,
    d.madeAt,
  );
}

/** Its person is told of `runner`'s: each goes at `goesAt`. */
function setGoes(sql: SqlStorage, runner: string, goesAt: number): void {
  sql.exec(
    "UPDATE CodespaceDownload SET goesAt = ? WHERE runner = ?",
    goesAt,
    runner,
  );
}

function selectDownload(
  sql: SqlStorage,
  id: number,
): Codespace.Download | undefined {
  return sql
    .exec<DownloadRow>(
      `SELECT ${DOWNLOAD} FROM CodespaceDownload WHERE id = ?`,
      id,
    )
    .toArray()
    .map(downloadOf)[0];
}

function downloadsOf(
  sql: SqlStorage,
  runner: string,
): readonly Codespace.Download[] {
  return sql
    .exec<DownloadRow>(
      `SELECT ${DOWNLOAD} FROM CodespaceDownload WHERE runner = ? ORDER BY id`,
      runner,
    )
    .toArray()
    .map(downloadOf);
}

/** Those its person was told of, the last to go first, `limit` at most. */
function listDownloads(
  sql: SqlStorage,
  now: number,
  limit: number,
): readonly Codespace.Download[] {
  return sql
    .exec<DownloadRow>(
      `SELECT ${DOWNLOAD} FROM CodespaceDownload WHERE goesAt > ? ORDER BY goesAt DESC, id LIMIT ?`,
      now,
      limit,
    )
    .toArray()
    .map(downloadOf);
}

function removeDownload(sql: SqlStorage, id: number): void {
  sql.exec("DELETE FROM CodespaceDownload WHERE id = ?", id);
}

/** Those of `runner`'s made before `madeAt`. */
function removeOthers(sql: SqlStorage, runner: string, madeAt: number): void {
  sql.exec(
    "DELETE FROM CodespaceDownload WHERE runner = ? AND madeAt < ?",
    runner,
    madeAt,
  );
}

function removeDownloads(sql: SqlStorage, runner: string): boolean {
  return (
    sql.exec("DELETE FROM CodespaceDownload WHERE runner = ?", runner)
      .rowsWritten > 0
  );
}

/** When the next begins, or the next downloads go, ms; null: none does. */
function next(sql: SqlStorage): number | null {
  return sql
    .exec<{ readonly at: number | null }>(
      "SELECT min(at) AS at FROM (SELECT min(lastAt) AS at FROM Codespace WHERE lastAt IS NOT NULL " +
        "UNION ALL SELECT min(goesAt) FROM CodespaceDownload WHERE goesAt IS NOT NULL)",
    )
    .one().at;
}

/** The next codespace, by its runner, whose downloads' time is up. */
function selectOver(sql: SqlStorage, now: number): string | undefined {
  return sql
    .exec<{ readonly runner: string }>(
      "SELECT runner FROM CodespaceDownload WHERE goesAt <= ? ORDER BY goesAt LIMIT 1",
      now,
    )
    .toArray()[0]?.runner;
}

export type { Last };
export {
  downloadsOf,
  insert,
  listDownloads,
  next,
  putDownload,
  remove,
  removeDownload,
  removeDownloads,
  removeOthers,
  select,
  selectDownload,
  selectOf,
  selectOver,
  setAsked,
  setClosed,
  setClosing,
  setDone,
  setFailed,
  setGoes,
  takeDue,
};
