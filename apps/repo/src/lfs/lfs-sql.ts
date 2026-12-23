// The lfs aspect's tables (backend-sql): a row for each file's contents, by their SHA-256, and the
// keys waiting to be deleted from R2.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/lfs/0001-tables.sql";
import migration0002 from "../../migrations/lfs/0002-forks.sql";
import migration0003 from "../../migrations/lfs/0003-removed.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Repo from "../repo/repo.ts";
import type * as Lfs from "./lfs.ts";

const lfsMigrations: readonly Migration[] = [
  { aspect: "lfs", version: 1, name: "tables", sql: migration0001 },
  { aspect: "lfs", version: 2, name: "forks", sql: migration0002 },
  { aspect: "lfs", version: 3, name: "removed", sql: migration0003 },
];

type LfsRow = {
  readonly oid: string;
  readonly bytes: number;
  readonly state: Lfs.State;
  readonly key: string;
  readonly uploaderId: number;
  readonly uploaderOwnerId: number | null;
  readonly at: number;
  readonly standing: Lfs.Standing;
};

const COLUMNS =
  "oid, bytes, state, key, uploader_id AS uploaderId, uploader_owner_id AS uploaderOwnerId, at, standing";

const fromRow = (r: LfsRow): Lfs.Val => ({
  oid: r.oid,
  bytes: r.bytes,
  state: r.state,
  key: r.key,
  uploader: { accountId: r.uploaderId, ownerId: r.uploaderOwnerId },
  at: r.at,
  standing: r.standing,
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

/** The files that commits of this repository's own name: those that aren't here are missing. Answers those that are. */
function noteMissing(sql: SqlStorage, named: Named): Named {
  return named.filter(([oid, bytes]) => {
    if (select(sql, oid)?.state === "here") return true;
    sql.exec(
      "INSERT OR IGNORE INTO lfs_missing (oid, bytes) VALUES (?, ?)",
      oid,
      bytes,
    );
    return false;
  });
}

const isMissing = (sql: SqlStorage, oid: string): boolean =>
  sql.exec("SELECT 1 FROM lfs_missing WHERE oid = ?", oid).toArray().length > 0;

/**
 * This repository's own commits name these: any that came for a pull request is its own from now.
 * Answers the bytes it newly counts.
 */
function own(sql: SqlStorage, named: Named): number {
  let bytes = 0;
  for (const [oid] of named)
    for (const row of sql.exec<{ bytes: number }>(
      "UPDATE lfs_objects SET standing = 'own' WHERE oid = ? AND standing = 'pull' RETURNING bytes",
      oid,
    ))
      bytes += row.bytes;
  return bytes;
}

/** Whose commits name files here: another repository in the network, through a pull request or a sync. */
interface From {
  readonly repoId: number;
  /** The pull request, while it isn't merged; null: these are this repository's own commits now. */
  readonly pull: number | null;
}

/** The files `from`'s commits name that aren't this repository's own yet: those not here wait for it. */
function noteNamed(sql: SqlStorage, named: Named, from: From): void {
  for (const [oid, bytes] of named) {
    const held = select(sql, oid);
    const here = held?.state === "here";
    if (here && (held.standing !== "pull" || from.pull === null)) continue;
    sql.exec(
      "INSERT INTO lfs_named (oid, from_id, pull, bytes, waiting) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT DO UPDATE SET bytes = excluded.bytes, waiting = excluded.waiting",
      oid,
      from.repoId,
      from.pull ?? 0,
      bytes,
      here ? 0 : 1,
    );
  }
}

/** A file to ask another repository for, as a pointer from there names it. */
interface Sought {
  readonly oid: string;
  readonly bytes: number;
}

/** Up to `limit` files to ask repository `from` for, after `after`; one may be named with several sizes. */
function selectSought(
  sql: SqlStorage,
  from: number,
  after: string,
  limit: number,
): Sought[] {
  return sql
    .exec<{ oid: string; bytes: number }>(
      "SELECT oid, bytes FROM lfs_named WHERE from_id = ? AND waiting = 1 AND oid > ? ORDER BY oid LIMIT ?",
      from,
      after,
      limit,
    )
    .toArray();
}

/** The repositories still to be asked for the file `oid`, up to `limit`. */
const selectAskable = (sql: SqlStorage, oid: string, limit: number): number[] =>
  sql
    .exec<{ from_id: number }>(
      "SELECT DISTINCT from_id FROM lfs_named WHERE oid = ? AND waiting = 1 LIMIT ?",
      oid,
      limit,
    )
    .toArray()
    .map((r) => r.from_id);

/**
 * The file `oid` is here, so repository `from` needn't be asked for it: only what an unmerged pull
 * request of its names is still to be known.
 */
function setAsked(sql: SqlStorage, from: number, oid: string): void {
  sql.exec(
    "DELETE FROM lfs_named WHERE oid = ? AND from_id = ? AND pull = 0",
    oid,
    from,
  );
  sql.exec(
    "UPDATE lfs_named SET waiting = 0 WHERE oid = ? AND from_id = ? AND waiting = 1",
    oid,
    from,
  );
}

/** A file another repository in the network holds, taken here with the ledger's borrow of its key. */
function insertBorrowed(
  sql: SqlStorage,
  file: Lfs.Lent,
  standing: Lfs.Standing,
  now: number,
): void {
  sql.exec(
    "INSERT INTO lfs_objects (oid, bytes, state, key, uploader_id, uploader_owner_id, at, standing) " +
      "VALUES (?, ?, 'here', ?, ?, ?, ?, ?)",
    file.oid,
    file.bytes,
    file.key,
    file.uploader.accountId,
    file.uploader.ownerId,
    now,
    standing,
  );
  sql.exec("DELETE FROM lfs_missing WHERE oid = ?", file.oid);
  sql.exec("DELETE FROM lfs_gone WHERE key = ?", file.key);
}

/** Up to `limit` files that unmerged pull request `pull` names, each with where it came from. */
const selectByPull = (
  sql: SqlStorage,
  pull: number,
  limit: number,
): (Sought & { readonly from: number })[] =>
  sql
    .exec<{ oid: string; bytes: number; from: number }>(
      'SELECT oid, bytes, from_id AS "from" FROM lfs_named WHERE pull = ? ORDER BY oid LIMIT ?',
      pull,
      limit,
    )
    .toArray();

const removeNamed = (sql: SqlStorage, oid: string, pull: number): void => {
  sql.exec("DELETE FROM lfs_named WHERE oid = ? AND pull = ?", oid, pull);
};

/** What of a file another repository is lent. */
const lentOf = ({ oid, bytes, key, uploader, at }: Lfs.Val): Lfs.Lent => ({
  oid,
  bytes,
  key,
  uploader,
  at,
});

/** Those of the files `named` that are here, for another repository to take. */
const selectLent = (sql: SqlStorage, named: readonly string[]): Lfs.Lent[] =>
  named.flatMap((oid) => {
    const held = select(sql, oid);
    return held?.state === "here" ? [lentOf(held)] : [];
  });

/** Up to `limit` files that are here and came after `since`, in the order they came. */
function selectSince(
  sql: SqlStorage,
  since: Lfs.Since,
  limit: number,
): Lfs.Lent[] {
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
    .map((row) => lentOf(fromRow(row)));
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

/** `file` was removed by `by`; removed before and sent again, this is the time that counts. */
function insertRemoved(
  sql: SqlStorage,
  file: Pick<Lfs.Val, "oid" | "bytes">,
  by: Repo.Actor,
  now: number,
): void {
  sql.exec(
    "INSERT OR REPLACE INTO lfs_removed (oid, bytes, at, by_id, by_owner_id) VALUES (?, ?, ?, ?, ?)",
    file.oid,
    file.bytes,
    now,
    by.accountId,
    by.ownerId,
  );
}

/** When the file `oid` was removed, and who did; undefined when nobody has removed it. */
function selectRemoved(sql: SqlStorage, oid: string): Lfs.Removed | undefined {
  const [row] = sql
    .exec<{ at: number; by_id: number; by_owner_id: number | null }>(
      "SELECT at, by_id, by_owner_id FROM lfs_removed WHERE oid = ?",
      oid,
    )
    .toArray();
  return row === undefined
    ? undefined
    : {
        at: row.at,
        by: { accountId: row.by_id, ownerId: row.by_owner_id },
      };
}

/** The most missing files counted: past it, only that there are more. */
const MISSING_COUNTED = 10_000;

/**
 * How many files are missing, and their bytes together, of the first MISSING_COUNTED; `more`: there are
 * others. What only an unmerged pull request names isn't among them: anybody can open one.
 */
function countMissing(sql: SqlStorage): Lfs.Missing {
  const { files, bytes } = sql
    .exec<{ files: number; bytes: number }>(
      "SELECT COUNT(*) AS files, COALESCE(SUM(bytes), 0) AS bytes FROM (SELECT bytes FROM lfs_missing LIMIT ?)",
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

export type { From, Named, Sought };
export {
  lfsMigrations as migrations,
  countMissing,
  expect,
  forgetGone,
  insertBorrowed,
  insertGone,
  insertRemoved,
  isMissing,
  isPurged,
  markHere,
  noteMissing,
  noteNamed,
  own,
  remove,
  removeNamed,
  select,
  selectAskable,
  selectByPull,
  selectFollowed,
  selectGone,
  selectLent,
  selectOldest,
  selectOverdue,
  selectPage,
  selectPurged,
  selectRemoved,
  selectSince,
  selectSought,
  setAsked,
  setFollowed,
  setPurged,
};
