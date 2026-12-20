// The ci aspect's dependency cache rows (migration ci 16). Only ci-caches-ops writes them.
import type { SqlStorage } from "@cloudflare/workers-types";

type Status = "uploading" | "ready" | "failed" | "deleted";

type CacheRow = {
  readonly id: number;
  readonly scope: string;
  readonly key: string;
  readonly version: string;
  readonly size: number;
  readonly status: Status;
  readonly runId: number | null;
  readonly jobId: number | null;
  readonly uploadId: string | null;
  readonly reservationId: string | null;
  readonly createdAt: number;
  readonly accessedAt: number;
};

/** A list's order: GitHub's sorts, as columns. */
type Sort = "created_at" | "accessed_at" | "size";

/** GitHub's list filters: a scope (`ref`) and a key prefix, each "" for any. */
interface Filter {
  readonly ref: string;
  readonly key: string;
}

const COLUMNS =
  "id, scope, key, version, size, status, run_id AS runId, job_id AS jobId, upload_id AS uploadId, reservation_id AS reservationId, created_at AS createdAt, accessed_at AS accessedAt";

const rowsOf = (cursor: Iterable<CacheRow>): CacheRow[] =>
  [...cursor].map((r) => ({ ...r }));

function select(sql: SqlStorage, id: number): CacheRow | undefined {
  return rowsOf(
    sql.exec<CacheRow>(`SELECT ${COLUMNS} FROM ci_caches WHERE id = ?`, id),
  )[0];
}

/** An entry found for a job, with its parts' hashes as they're kept (JSON, or null). */
type CacheHitRow = CacheRow & { readonly parts: string | null };

const HIT_COLUMNS = COLUMNS + ", parts";

/** A ready entry of `scope` and `version` whose key starts with the prefix (bound twice: from, to). */
const PREFIX =
  "scope = ? AND version = ? AND key >= ? AND key < ? AND status = 'ready'";

/** How many of a prefix's matches are walked before the newest rows are looked at instead. */
const PREFIX_WALK = 256;

/** How many of the newest entries are looked at for a prefix that matches more than PREFIX_WALK. */
const NEWEST = 64;

/**
 * The newest ready entry in `scope` with `version` whose key is `key` (`exact`) or starts with it.
 * A prefix's newest is its highest id, as ids are given in the order entries are made. Up to
 * PREFIX_WALK of its matches are walked on ci_caches_lookup, which holds the id. A prefix that
 * matches more is a restore key matching what many saves made, and its newest is then almost always
 * among the NEWEST entries made: their highest match is the prefix's, as a newer match would be
 * among them. Only when none of those matches is the whole range walked.
 */
function selectHit(
  sql: SqlStorage,
  scope: string,
  version: string,
  key: string,
  exact: boolean,
): CacheHitRow | undefined {
  if (exact)
    return sql
      .exec<CacheHitRow>(
        `SELECT ${HIT_COLUMNS} FROM ci_caches WHERE scope = ? AND version = ? AND key = ? AND status = 'ready' ORDER BY id DESC LIMIT 1`,
        scope,
        version,
        key,
      )
      .toArray()[0];
  const args = [scope, version, key, key + "\u{10ffff}"];
  const some = sql
    .exec<{ n: number; id: number | null }>(
      `SELECT COUNT(*) AS n, MAX(id) AS id FROM (SELECT id FROM ci_caches WHERE ${PREFIX} LIMIT ?)`,
      ...args,
      PREFIX_WALK,
    )
    .one();
  const newest = (): number | null =>
    sql
      .exec<{ id: number | null }>(
        `SELECT MAX(id) AS id FROM (SELECT id, scope, version, key, status FROM ci_caches ORDER BY id DESC LIMIT ?) WHERE ${PREFIX}`,
        NEWEST,
        ...args,
      )
      .one().id;
  const all = (): number | null =>
    sql
      .exec<{ id: number | null }>(
        `SELECT MAX(id) AS id FROM ci_caches WHERE ${PREFIX}`,
        ...args,
      )
      .one().id;
  const id = some.n < PREFIX_WALK ? some.id : (newest() ?? all());
  return id === null
    ? undefined
    : sql
        .exec<CacheHitRow>(
          `SELECT ${HIT_COLUMNS} FROM ci_caches WHERE id = ?`,
          id,
        )
        .toArray()[0];
}

function touch(sql: SqlStorage, id: number, now: number): void {
  sql.exec("UPDATE ci_caches SET accessed_at = ? WHERE id = ?", now, id);
}

/** Whether `scope` holds `key` at `version`, ready or uploading since `since`. */
function taken(
  sql: SqlStorage,
  scope: string,
  version: string,
  key: string,
  since: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ci_caches WHERE scope = ? AND version = ? AND key = ? AND (status = 'ready' OR (status = 'uploading' AND created_at > ?)) LIMIT 1",
        scope,
        version,
        key,
        since,
      )
      .toArray().length > 0
  );
}

/** Bytes and entries held (ready entries, and uploads begun since `since`), and how many are ready. */
function held(
  sql: SqlStorage,
  since: number,
): {
  readonly bytes: number;
  readonly entries: number;
  readonly ready: number;
} {
  const r = sql
    .exec<{ bytes: number | null; entries: number; ready: number | null }>(
      "SELECT SUM(size) AS bytes, COUNT(*) AS entries, SUM(status = 'ready') AS ready FROM ci_caches WHERE status = 'ready' OR (status = 'uploading' AND created_at > ?)",
      since,
    )
    .one();
  return { bytes: r.bytes ?? 0, entries: r.entries, ready: r.ready ?? 0 };
}

/** The least recently used ready entries, at most `limit`. */
function selectLru(sql: SqlStorage, limit: number): CacheRow[] {
  return rowsOf(
    sql.exec<CacheRow>(
      `SELECT ${COLUMNS} FROM ci_caches WHERE status = 'ready' ORDER BY accessed_at, id LIMIT ?`,
      limit,
    ),
  );
}

function insert(
  sql: SqlStorage,
  e: {
    readonly scope: string;
    readonly key: string;
    readonly version: string;
    readonly size: number;
    readonly runId: number;
    readonly jobId: number;
    readonly reservationId: string;
    readonly now: number;
  },
): number {
  return sql
    .exec<{ id: number }>(
      "INSERT INTO ci_caches (scope, key, version, size, status, run_id, job_id, reservation_id, created_at, accessed_at) VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?) RETURNING id",
      e.scope,
      e.key,
      e.version,
      e.size,
      e.runId,
      e.jobId,
      e.reservationId,
      e.now,
      e.now,
    )
    .one().id;
}

function setStatus(sql: SqlStorage, id: number, status: Status): void {
  sql.exec("UPDATE ci_caches SET status = ? WHERE id = ?", status, id);
}

/** The entry is whole: what its parts hash to is kept with it, as JSON, or null when its runner didn't say. */
function setReady(sql: SqlStorage, id: number, parts: string | null): void {
  sql.exec(
    "UPDATE ci_caches SET status = 'ready', parts = ? WHERE id = ?",
    parts,
    id,
  );
}

function setUpload(sql: SqlStorage, id: number, uploadId: string): void {
  sql.exec("UPDATE ci_caches SET upload_id = ? WHERE id = ?", uploadId, id);
}

function where(f: Filter): { sql: string; args: (string | number)[] } {
  const w = ["status = 'ready'"];
  const args: (string | number)[] = [];
  if (f.ref !== "") {
    w.push("scope = ?");
    args.push(f.ref);
  }
  if (f.key !== "") {
    w.push("key >= ? AND key < ?");
    args.push(f.key, f.key + "\u{10ffff}");
  }
  return { sql: w.join(" AND "), args };
}

function count(sql: SqlStorage, f: Filter): number {
  const w = where(f);
  return sql
    .exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ci_caches WHERE ${w.sql}`,
      ...w.args,
    )
    .one().n;
}

function selectPage(
  sql: SqlStorage,
  f: Filter,
  sort: Sort,
  asc: boolean,
  limit: number,
  offset: number,
): CacheRow[] {
  const w = where(f);
  const dir = asc ? "ASC" : "DESC";
  return rowsOf(
    sql.exec<CacheRow>(
      `SELECT ${COLUMNS} FROM ci_caches WHERE ${w.sql} ORDER BY ${sort} ${dir}, id ${dir} LIMIT ? OFFSET ?`,
      ...w.args,
      limit,
      offset,
    ),
  );
}

/** Ready entries with `key` exactly, in `ref` ("" for any), at most `limit`. */
function selectByKey(
  sql: SqlStorage,
  key: string,
  ref: string,
  limit: number,
): CacheRow[] {
  return rowsOf(
    ref === ""
      ? sql.exec<CacheRow>(
          `SELECT ${COLUMNS} FROM ci_caches WHERE key = ? AND status = 'ready' LIMIT ?`,
          key,
          limit,
        )
      : sql.exec<CacheRow>(
          `SELECT ${COLUMNS} FROM ci_caches WHERE key = ? AND scope = ? AND status = 'ready' LIMIT ?`,
          key,
          ref,
          limit,
        ),
  );
}

function countByKey(sql: SqlStorage, key: string, ref: string): number {
  return (
    ref === ""
      ? sql.exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM ci_caches WHERE key = ? AND status = 'ready'",
          key,
        )
      : sql.exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM ci_caches WHERE key = ? AND scope = ? AND status = 'ready'",
          key,
          ref,
        )
  ).one().n;
}

function selectPolicy(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ n: number }>(
      "SELECT max_bytes AS n FROM ci_cache_policy WHERE one = 1",
    )
    .toArray()[0]?.n;
}

function setPolicy(sql: SqlStorage, bytes: number): void {
  sql.exec(
    "INSERT INTO ci_cache_policy (one, max_bytes) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET max_bytes = excluded.max_bytes",
    bytes,
  );
}

export type { CacheRow as Row, Filter, Sort, Status };
export {
  count,
  countByKey,
  insert,
  select,
  selectByKey,
  selectHit,
  selectLru,
  selectPage,
  selectPolicy,
  setPolicy,
  setReady,
  setStatus,
  setUpload,
  taken,
  touch,
  held,
};
