// The overlaps aspect's table (migrations/overlaps): one row per open branch, the paths it changes
// against its base. Every statement reads or writes one row by a key, or a page of at most PAGE + 1
// rows by ref.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/overlaps/0001-branches.sql";
import migration0002 from "../../migrations/overlaps/0002-pushed.sql";
import migration0003 from "../../migrations/overlaps/0003-separator.sql";
import * as Overlaps from "./overlaps.ts";

const overlapsMigrations: readonly Migration[] = [
  { aspect: "overlaps", version: 1, name: "branches", sql: migration0001 },
  { aspect: "overlaps", version: 2, name: "pushed", sql: migration0002 },
  { aspect: "overlaps", version: 3, name: "separator", sql: migration0003 },
];

type RowSql = {
  readonly ref: string;
  readonly baseRef: string;
  readonly headOid: string;
  readonly paths: string;
  readonly wide: string | null;
  readonly pull: number | null;
  readonly listed: string;
  readonly pushedAt: number;
  readonly agentId: number | null;
  readonly ownerId: number | null;
};

const COLUMNS =
  "ref, base_ref AS baseRef, head_oid AS headOid, paths, wide, pull, listed, pushed_at AS pushedAt, agent_id AS agentId, owner_id AS ownerId";

/** Joins a row's paths: a name in a tree holds no slash, so no path has two in a row. A newline it may. */
const BETWEEN = "//";

const pathsOf = (text: string): string[] =>
  text === "" ? [] : text.split(BETWEEN);

function numbers(json: string): number[] {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v)
    ? v.filter((x): x is number => typeof x === "number")
    : [];
}

function fromRow(r: RowSql): Overlaps.Row {
  return {
    ref: r.ref,
    baseRef: r.baseRef,
    headOid: r.headOid,
    paths: pathsOf(r.paths),
    wide: r.wide === "capped" || r.wide === "unrelated" ? r.wide : null,
    pull: r.pull,
    listed: numbers(r.listed),
    pushedAt: r.pushedAt,
    agentId: r.agentId,
    ownerId: r.ownerId,
  };
}

// The PAGE + 1 most recently pushed rows, kept in memory while the object is awake: a push's answer,
// a commit's, a hook's e.work and each pull request's check all read them, and only this file writes
// them. A write never changes the copy. It names the branch it touched, and the next read takes that
// one row again by its key. It's taken again at each read until the write's transaction has ended
// (transactionSync runs whole before any microtask), so a copy never outlives a rollback. That rests on
// no write here being made in the async storage.transaction, whose awaits let microtasks run.

interface Kept {
  /** Newest pushed first, at most PAGE + 1: the whole table when it's fewer. Undefined: to be read. */
  rows: readonly Overlaps.Row[] | undefined;
  /** The branches written since they were last read, and whether that write's transaction has ended. */
  readonly touched: Map<string, boolean>;
}

const KEPT_ROWS = Overlaps.PAGE + 1;
/** More branches touched than this (a push of many) and the page is read again whole. */
const TOUCHED_MAX = 20;
/**
 * The most memory a copy takes, about, of the object's 128 MB: a full page of branches at CAP_PATHS
 * is some 5 MB at 60 characters a path. One with longer paths isn't kept, and is read each time.
 */
const KEPT_BYTES = 8_000_000;
/** A path's string and its place in the array, besides its characters. */
const PATH_BYTES = 32;

const bytesOf = (rows: readonly Overlaps.Row[]): number =>
  rows.reduce(
    (sum, r) => r.paths.reduce((n, p) => n + p.length + PATH_BYTES, sum),
    0,
  );

const keptBy = new WeakMap<SqlStorage, Kept>();

function keptOf(sql: SqlStorage): Kept {
  let kept = keptBy.get(sql);
  if (kept === undefined) {
    kept = { rows: undefined, touched: new Map() };
    keptBy.set(sql, kept);
  }
  return kept;
}

/** Forget `sql`'s copy: its storage was wiped, or a test wrote the table itself. */
function forgetKept(sql: SqlStorage): void {
  keptBy.delete(sql);
}

/** Branch `ref`'s row was written, or deleted. */
function touch(sql: SqlStorage, ref: string): void {
  const kept = keptOf(sql);
  const { touched } = kept;
  touched.set(ref, false);
  if (touched.size > TOUCHED_MAX) kept.rows = undefined;
  queueMicrotask(() => {
    // With no copy to catch up, nothing need be remembered of a write that has ended.
    if (kept.rows === undefined) touched.delete(ref);
    else if (touched.has(ref)) touched.set(ref, true);
  });
}

/** Newest pushed first, then by ref, as overlap_branches_pushed's reads are. */
const newestFirst = (a: Overlaps.Row, b: Overlaps.Row): number =>
  b.pushedAt - a.pushedAt || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);

/**
 * `rows` with each touched branch as it stands now; undefined when the page can't be told from them:
 * it was full and has lost a row, so one that was past its end belongs in it.
 */
function caughtUp(
  sql: SqlStorage,
  rows: readonly Overlaps.Row[],
  touched: ReadonlyMap<string, boolean>,
): readonly Overlaps.Row[] | undefined {
  const end = rows.length < KEPT_ROWS ? undefined : rows.at(-1);
  const now = rows.filter((r) => !touched.has(r.ref));
  for (const ref of touched.keys()) {
    const row = selectBranch(sql, ref);
    if (row !== undefined && (end === undefined || newestFirst(row, end) <= 0))
      now.push(row);
  }
  if (end !== undefined && now.length < KEPT_ROWS) return undefined;
  return now.sort(newestFirst).slice(0, KEPT_ROWS);
}

/**
 * The PAGE + 1 most recently pushed open branches, newest first: what the synchronous reads compare
 * with. From the copy: a row read for each branch written since, and the page itself once a wake.
 */
function selectRecent(sql: SqlStorage): readonly Overlaps.Row[] {
  const kept = keptOf(sql);
  const { touched } = kept;
  if (kept.rows !== undefined && touched.size === 0) return kept.rows;
  const rows =
    (kept.rows === undefined ? undefined : caughtUp(sql, kept.rows, touched)) ??
    readRecent(sql);
  kept.rows = bytesOf(rows) <= KEPT_BYTES ? rows : undefined;
  for (const [ref, ended] of touched) if (ended) touched.delete(ref);
  return rows;
}

function readRecent(sql: SqlStorage): Overlaps.Row[] {
  return sql
    .exec<RowSql>(
      "SELECT " +
        COLUMNS +
        " FROM overlap_branches ORDER BY pushed_at DESC, ref LIMIT ?",
      KEPT_ROWS,
    )
    .toArray()
    .map(fromRow);
}

/** Pull request `number`'s row, if it has one. One read through overlap_branches_pull. */
function selectByPull(
  sql: SqlStorage,
  number: number,
): Overlaps.Row | undefined {
  const r = sql
    .exec<RowSql>(
      "SELECT " + COLUMNS + " FROM overlap_branches WHERE pull = ?",
      number,
    )
    .toArray()[0];
  return r === undefined ? undefined : fromRow(r);
}

/**
 * The rows after `after` by ref, at most `limit`: a page of the open branches' rows. From the copy
 * when it holds them all.
 */
function selectPage(
  sql: SqlStorage,
  after: string,
  limit: number,
): Overlaps.Row[] {
  const recent = selectRecent(sql);
  if (recent.length < KEPT_ROWS)
    return recent
      .filter((r) => r.ref > after)
      .sort((a, b) => (a.ref < b.ref ? -1 : 1))
      .slice(0, limit);
  return sql
    .exec<RowSql>(
      "SELECT " +
        COLUMNS +
        " FROM overlap_branches WHERE ref > ? ORDER BY ref LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/**
 * `row.ref`'s measure, keeping what its last check named. Writes only when something it holds
 * changed (rule 3): whether it wrote. A pull request taking a branch's row takes it whole; another
 * row holding that pull request (its head moved to another branch) lets go of it first.
 */
function putMeasure(
  sql: SqlStorage,
  row: Omit<Overlaps.Row, "listed">,
): boolean {
  if (row.pull !== null)
    for (const other of sql
      .exec<{ ref: string }>(
        "UPDATE overlap_branches SET pull = NULL WHERE pull = ? AND ref != ? RETURNING ref",
        row.pull,
        row.ref,
      )
      .toArray())
      touch(sql, other.ref);
  const changed = sql
    .exec(
      "INSERT INTO overlap_branches (ref, base_ref, head_oid, paths, wide, pull, pushed_at, agent_id, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (ref) DO UPDATE SET base_ref = excluded.base_ref, head_oid = excluded.head_oid, " +
        "paths = excluded.paths, wide = excluded.wide, pull = excluded.pull, pushed_at = excluded.pushed_at, " +
        "agent_id = excluded.agent_id, owner_id = excluded.owner_id " +
        "WHERE base_ref IS NOT excluded.base_ref OR head_oid IS NOT excluded.head_oid OR " +
        "paths IS NOT excluded.paths OR wide IS NOT excluded.wide OR pull IS NOT excluded.pull " +
        "RETURNING ref",
      row.ref,
      row.baseRef,
      row.headOid,
      row.paths.join(BETWEEN),
      row.wide,
      row.pull,
      row.pushedAt,
      row.agentId,
      row.ownerId,
    )
    .toArray();
  if (changed.length === 0) return false;
  touch(sql, row.ref);
  return true;
}

/** Branch `ref`'s row, if it has one. One read by key. */
function selectBranch(sql: SqlStorage, ref: string): Overlaps.Row | undefined {
  const r = sql
    .exec<RowSql>(
      "SELECT " + COLUMNS + " FROM overlap_branches WHERE ref = ?",
      ref,
    )
    .toArray()[0];
  return r === undefined ? undefined : fromRow(r);
}

/** Branch `ref` deleted, or its work all in the default branch (at `headOid`, if given): its row goes. What it held, if anything. */
function deleteBranch(
  sql: SqlStorage,
  ref: string,
  headOid?: string,
): Overlaps.Row | undefined {
  const row = selectBranch(sql, ref);
  if (row === undefined || (headOid !== undefined && row.headOid !== headOid))
    return undefined;
  sql.exec("DELETE FROM overlap_branches WHERE ref = ?", ref);
  touch(sql, ref);
  return row;
}

/**
 * A sweep's re-measure of branch `ref` at `headOid` (its whole set against the default branch):
 * kept only if the row is still at that head and no pull request's (whose merge/compute measures
 * it), and written only when it changed.
 */
function keepMeasured(
  sql: SqlStorage,
  ref: string,
  headOid: string,
  paths: readonly string[],
  wide: Overlaps.Row["wide"],
): void {
  const text = paths.join(BETWEEN);
  const written = sql.exec(
    "UPDATE overlap_branches SET paths = ?, wide = ? WHERE ref = ? AND head_oid = ? AND pull IS NULL " +
      "AND (paths IS NOT ? OR wide IS NOT ?) RETURNING ref",
    text,
    wide,
    ref,
    headOid,
    text,
    wide,
  );
  if (written.toArray().length > 0) touch(sql, ref);
}

/** What `ref`'s last check named; written only when it changed. */
function setListed(
  sql: SqlStorage,
  ref: string,
  listed: readonly number[],
): void {
  const json = JSON.stringify(listed);
  const written = sql.exec(
    "UPDATE overlap_branches SET listed = ? WHERE ref = ? AND listed IS NOT ? RETURNING ref",
    json,
    ref,
    json,
  );
  if (written.toArray().length > 0) touch(sql, ref);
}

/**
 * Pull request `number` closed or merged: what its last check named, for re-checking. Its row goes
 * when `gone` (merged, or a head that isn't a branch here); otherwise the branch is still open work
 * and keeps its row, no longer a pull request's.
 */
function releasePull(
  sql: SqlStorage,
  number: number,
  merged: boolean,
): number[] {
  const row = selectByPull(sql, number);
  if (row === undefined) return [];
  if (merged || row.ref.startsWith("refs/pull/"))
    sql.exec("DELETE FROM overlap_branches WHERE ref = ?", row.ref);
  else
    sql.exec(
      "UPDATE overlap_branches SET pull = NULL, listed = '[]' WHERE ref = ?",
      row.ref,
    );
  touch(sql, row.ref);
  return [...row.listed];
}

/** Whether the backfill was queued, or never needed. One read. */
function backfilled(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM overlaps_backfill WHERE one = 1").toArray().length >
    0
  );
}

function setBackfilled(sql: SqlStorage, at: number): void {
  sql.exec(
    "INSERT INTO overlaps_backfill (one, at) VALUES (1, ?) ON CONFLICT (one) DO NOTHING",
    at,
  );
}

export {
  overlapsMigrations as migrations,
  backfilled,
  setBackfilled,
  selectByPull,
  selectPage,
  putMeasure,
  selectBranch,
  selectRecent,
  forgetKept as forget,
  deleteBranch,
  keepMeasured,
  setListed,
  releasePull,
};
