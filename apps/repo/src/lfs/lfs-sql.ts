// The lfs aspect's tables (backend-sql): a row for each file's contents, by their SHA-256, and the
// keys waiting to be deleted from R2.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/lfs/0001-tables.sql";
import migration0002 from "../../migrations/lfs/0002-forks.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Repo from "../repo/repo.ts";
import type * as Lfs from "./lfs.ts";

const lfsMigrations: readonly Migration[] = [
  { aspect: "lfs", version: 1, name: "tables", sql: migration0001 },
  { aspect: "lfs", version: 2, name: "forks", sql: migration0002 },
];

type LfsRow = {
  readonly oid: string;
  readonly bytes: number;
  readonly state: Lfs.State;
  readonly key: string;
  readonly uploaderId: number;
  readonly uploaderOwnerId: number | null;
  readonly at: number;
  readonly counted: number;
};

const COLUMNS =
  "oid, bytes, state, key, uploader_id AS uploaderId, uploader_owner_id AS uploaderOwnerId, at, counted";

const fromRow = (r: LfsRow): Lfs.Val => ({
  oid: r.oid,
  bytes: r.bytes,
  state: r.state,
  key: r.key,
  uploader: { accountId: r.uploaderId, ownerId: r.uploaderOwnerId },
  at: r.at,
  counted: r.counted === 1,
});

function select(sql: SqlStorage, oid: string): Lfs.Val | undefined {
  const row = sql
    .exec<LfsRow>("SELECT " + COLUMNS + " FROM lfs_objects WHERE oid = ?", oid)
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/**
 * Expect a file: a new row, or one already expected, whose size, uploader and time become these and
 * whose key stays, so everyone sending the same contents sends them to one place. One that's here is
 * left as it is.
 */
function expect(
  sql: SqlStorage,
  file: Lfs.Asked,
  key: string,
  uploader: Repo.Actor,
  now: number,
): void {
  sql.exec(
    "INSERT INTO lfs_objects (oid, bytes, state, key, uploader_id, uploader_owner_id, at) " +
      "VALUES (?, ?, 'expected', ?, ?, ?, ?) ON CONFLICT (oid) DO UPDATE SET bytes = excluded.bytes, " +
      "uploader_id = excluded.uploader_id, uploader_owner_id = excluded.uploader_owner_id, " +
      "at = excluded.at WHERE state = 'expected'",
    file.oid,
    file.bytes,
    key,
    uploader.accountId,
    uploader.ownerId,
    now,
  );
}

/**
 * R2 holds the file `oid` at `key`, `bytes` long: it's here, and missing no longer. False when its row
 * isn't that any longer.
 */
function markHere(
  sql: SqlStorage,
  file: Pick<Lfs.Val, "oid" | "key" | "bytes">,
  now: number,
): boolean {
  const marked =
    sql.exec(
      "UPDATE lfs_objects SET state = 'here', at = ? WHERE oid = ? AND key = ? AND bytes = ? AND state = 'expected'",
      now,
      file.oid,
      file.key,
      file.bytes,
    ).rowsWritten > 0;
  if (marked) sql.exec("DELETE FROM lfs_missing WHERE oid = ?", file.oid);
  return marked;
}

/** Files that pointers name, each its SHA-256 and size. */
type Named = readonly (readonly [oid: string, bytes: number])[];

/** Whose commits name files here: another repository in the network, through a pull request or a sync. */
interface From {
  readonly repoId: number;
  /** The pull request, while it isn't merged. */
  readonly pull: number | null;
}

/**
 * The files that pointers new here name: those that aren't here are missing, and are to be asked of
 * `from`, where their commits came from another repository. One a push here named too is this
 * repository's own to miss, whatever else names it.
 */
function noteMissing(
  sql: SqlStorage,
  named: Named,
  from: From | undefined,
): void {
  for (const [oid, bytes] of named)
    sql.exec(
      "INSERT INTO lfs_missing (oid, bytes, from_id, pull) SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS " +
        "(SELECT 1 FROM lfs_objects WHERE oid = ?1 AND state = 'here') ON CONFLICT (oid) DO UPDATE SET " +
        "bytes = excluded.bytes, from_id = COALESCE(excluded.from_id, from_id), " +
        "pull = CASE WHEN pull IS NULL THEN NULL ELSE excluded.pull END " +
        "WHERE excluded.from_id IS NOT from_id OR excluded.pull IS NOT pull",
      oid,
      bytes,
      from?.repoId ?? null,
      from?.pull ?? null,
    );
}

/** A file to ask another repository for, as the pointer here names it. */
interface Sought {
  readonly oid: string;
  readonly bytes: number;
  readonly pull: number | null;
}

/** Up to `limit` files to ask repository `from` for, after `after`. */
function selectSought(
  sql: SqlStorage,
  from: number,
  after: string,
  limit: number,
): Sought[] {
  return sql
    .exec<{ oid: string; bytes: number; pull: number | null }>(
      "SELECT oid, bytes, pull FROM lfs_missing WHERE from_id = ? AND oid > ? ORDER BY oid LIMIT ?",
      from,
      after,
      limit,
    )
    .toArray();
}

const selectMissing = (sql: SqlStorage, oid: string): Sought | undefined =>
  sql
    .exec<{ oid: string; bytes: number; pull: number | null }>(
      "SELECT oid, bytes, pull FROM lfs_missing WHERE oid = ?",
      oid,
    )
    .toArray()[0];

/** A file another repository in the network holds, taken here with the ledger's borrow of its key. */
function insertBorrowed(
  sql: SqlStorage,
  file: Lfs.Lent,
  counted: boolean,
  pull: number | null,
  now: number,
): void {
  sql.exec(
    "INSERT INTO lfs_objects (oid, bytes, state, key, uploader_id, uploader_owner_id, at, counted, pull) " +
      "VALUES (?, ?, 'here', ?, ?, ?, ?, ?, ?)",
    file.oid,
    file.bytes,
    file.key,
    file.uploader.accountId,
    file.uploader.ownerId,
    now,
    counted ? 1 : 0,
    pull,
  );
  sql.exec("DELETE FROM lfs_missing WHERE oid = ?", file.oid);
  sql.exec("DELETE FROM lfs_gone WHERE key = ?", file.key);
}

/** Up to `limit` files that are here and came after `since`, in the order they came. */
function selectSince(
  sql: SqlStorage,
  since: Lfs.Since,
  limit: number,
): Lfs.Val[] {
  return sql
    .exec<LfsRow>(
      "SELECT " +
        COLUMNS +
        " FROM lfs_objects WHERE state = 'here' AND (at, oid) > (?, ?) ORDER BY at, oid LIMIT ?",
      since.at,
      since.oid,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** How far this fork has taken the files of repository `source`: from the first, before it has. */
const selectFollowed = (sql: SqlStorage, source: number): number =>
  sql
    .exec<{ at: number }>(
      "SELECT at FROM lfs_followed WHERE source_id = ?",
      source,
    )
    .toArray()[0]?.at ?? 0;

function setFollowed(sql: SqlStorage, source: number, at: number): void {
  sql.exec(
    "INSERT OR REPLACE INTO lfs_followed (source_id, at) VALUES (?, ?)",
    source,
    at,
  );
}

/** Whether pull request `pull` brought a file, or names one that's missing. */
const isBrought = (sql: SqlStorage, pull: number): boolean =>
  sql
    .exec(
      "SELECT 1 FROM lfs_objects WHERE pull = ?1 UNION ALL SELECT 1 FROM lfs_missing WHERE pull = ?1 LIMIT 1",
      pull,
    )
    .toArray().length > 0;

/**
 * Pull request `pull` is merged: up to `limit` of the files it brought become the repository's own,
 * counted from now where `counted`. Answers how many there were, and the bytes newly counted.
 */
function takeBrought(
  sql: SqlStorage,
  pull: number,
  counted: boolean,
  limit: number,
): { readonly files: number; readonly bytes: number } {
  const rows = sql
    .exec<LfsRow>(
      "SELECT " + COLUMNS + " FROM lfs_objects WHERE pull = ? LIMIT ?",
      pull,
      limit,
    )
    .toArray();
  let bytes = 0;
  for (const row of rows) {
    if (counted && row.counted === 0) bytes += row.bytes;
    sql.exec(
      "UPDATE lfs_objects SET pull = NULL, counted = MAX(counted, ?) WHERE oid = ?",
      counted ? 1 : 0,
      row.oid,
    );
  }
  return { files: rows.length, bytes };
}

/** The same for up to `limit` it names that are missing; answers how many there were. */
const takeMissing = (sql: SqlStorage, pull: number, limit: number): number =>
  sql
    .exec(
      "UPDATE lfs_missing SET pull = NULL WHERE oid IN (SELECT oid FROM lfs_missing WHERE pull = ? LIMIT ?) RETURNING oid",
      pull,
      limit,
    )
    .toArray().length;

/** The most missing files counted: past it, only that there are more. */
const MISSING_COUNTED = 10_000;

/**
 * How many files are missing, and their bytes together, of the first MISSING_COUNTED; `more`: there are
 * others. Not what only an unmerged pull request names, which anybody can open.
 */
function countMissing(sql: SqlStorage): Lfs.Missing {
  const { files, bytes } = sql
    .exec<{ files: number; bytes: number }>(
      "SELECT COUNT(*) AS files, COALESCE(SUM(bytes), 0) AS bytes FROM (SELECT bytes FROM lfs_missing WHERE pull IS NULL LIMIT ?)",
      MISSING_COUNTED + 1,
    )
    .one();
  return files > MISSING_COUNTED
    ? { files: MISSING_COUNTED, bytes, more: true }
    : { files, bytes, more: false };
}

/** When the file longest expected was last signed for; undefined when none is. */
function selectOldest(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT at FROM lfs_objects WHERE state = 'expected' ORDER BY at LIMIT 1",
    )
    .toArray()[0]?.at;
}

/** Up to `limit` files expected since `before` or longer, the longest first. */
function selectOverdue(
  sql: SqlStorage,
  before: number,
  limit: number,
): Lfs.Val[] {
  return sql
    .exec<LfsRow>(
      "SELECT " +
        COLUMNS +
        " FROM lfs_objects WHERE state = 'expected' AND at <= ? ORDER BY at, oid LIMIT ?",
      before,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** Up to `limit` files, whatever their state: a purge's next page. */
function selectPage(sql: SqlStorage, limit: number): Lfs.Val[] {
  return sql
    .exec<LfsRow>("SELECT " + COLUMNS + " FROM lfs_objects LIMIT ?", limit)
    .toArray()
    .map(fromRow);
}

function remove(sql: SqlStorage, oid: string): void {
  sql.exec("DELETE FROM lfs_objects WHERE oid = ?", oid);
}

/** `key` is to be deleted from R2, once `after` has passed. */
function insertGone(sql: SqlStorage, key: string, after: number): void {
  sql.exec(
    "INSERT OR IGNORE INTO lfs_gone (after, key) VALUES (?, ?)",
    after,
    key,
  );
}

interface Gone {
  readonly after: number;
  readonly key: string;
}

/** Up to `limit` keys to delete, the soonest first. */
function selectGone(sql: SqlStorage, limit: number): Gone[] {
  return sql
    .exec<{ after: number; key: string }>(
      "SELECT after, key FROM lfs_gone ORDER BY after, key LIMIT ?",
      limit,
    )
    .toArray();
}

function forgetGone(sql: SqlStorage, gone: readonly Gone[]): void {
  for (const g of gone)
    sql.exec(
      "DELETE FROM lfs_gone WHERE after = ? AND key = ?",
      g.after,
      g.key,
    );
}

/** The last key a purge looked at in R2; "" before its first. */
function selectPurged(sql: SqlStorage): string {
  return (
    sql.exec<{ key: string }>("SELECT key FROM lfs_purge").toArray()[0]?.key ??
    ""
  );
}

/** Whether a purge has emptied the repository's folder in R2. */
const isPurged = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM lfs_purge WHERE done = 1").toArray().length > 0;

function setPurged(sql: SqlStorage, key: string, done: boolean): void {
  sql.exec(
    "INSERT OR REPLACE INTO lfs_purge (id, key, done) VALUES (1, ?, ?)",
    key,
    done ? 1 : 0,
  );
}

export type { From, Named };
export {
  lfsMigrations as migrations,
  countMissing,
  expect,
  forgetGone,
  insertBorrowed,
  insertGone,
  isBrought,
  isPurged,
  markHere,
  noteMissing,
  remove,
  select,
  selectFollowed,
  selectGone,
  selectMissing,
  selectOldest,
  selectOverdue,
  selectPage,
  selectPurged,
  selectSince,
  selectSought,
  setFollowed,
  setPurged,
  takeBrought,
  takeMissing,
};
