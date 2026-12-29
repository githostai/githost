// The usage aspect's tables (migrations/usage/), and the only code that reads or writes them. One
// object is one Tenant, so no row carries the tenant. Every RETURNING cursor is read (`.one()` /
// `.toArray()`): in workerd an unread one fails the object's commit.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0005 from "../../../migrations/usage/0005-tables.sql";
import migration0006 from "../../../migrations/usage/0006-image-reservations.sql";
import migration0007 from "../../../migrations/usage/0007-images.sql";
import migration0008 from "../../../migrations/usage/0008-totals.sql";
import migration0009 from "../../../migrations/usage/0009-reserved.sql";
import migration0010 from "../../../migrations/usage/0010-totals-from-rows.sql";
import migration0011 from "../../../migrations/usage/0011-assigned.sql";
import migration0012 from "../../../migrations/usage/0012-fetching.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Usage from "./usage.ts";

const migrations: readonly Migration[] = [
  { aspect: "usage", version: 5, name: "tables", sql: migration0005 },
  {
    aspect: "usage",
    version: 6,
    name: "image-reservations",
    sql: migration0006,
  },
  { aspect: "usage", version: 7, name: "images", sql: migration0007 },
  { aspect: "usage", version: 8, name: "totals", sql: migration0008 },
  { aspect: "usage", version: 9, name: "reserved", sql: migration0009 },
  {
    aspect: "usage",
    version: 10,
    name: "totals-from-rows",
    sql: migration0010,
  },
  { aspect: "usage", version: 11, name: "assigned", sql: migration0011 },
  { aspect: "usage", version: 12, name: "fetching", sql: migration0012 },
];

// ---- the instance's caps ----

/** The repository cap a site administrator set; undefined for the default. */
function selectRepositoryCap(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ repositories: number }>(
      "SELECT repositories FROM usage_caps WHERE id = 1",
    )
    .toArray()[0]?.repositories;
}

function upsertRepositoryCap(sql: SqlStorage, repositories: number): number {
  return sql
    .exec<{ repositories: number }>(
      "INSERT INTO usage_caps (id, repositories) VALUES (1, ?) " +
        "ON CONFLICT (id) DO UPDATE SET repositories = excluded.repositories " +
        "RETURNING repositories",
      repositories,
    )
    .one().repositories;
}

// ---- limits ----

type LimitsRow = {
  readonly unlimited: number;
  readonly plan: string;
  readonly label: string;
  readonly account: string;
  readonly page: string;
  readonly grace: number;
  readonly storageBytes: number;
  readonly repoCount: number;
  readonly ciSeconds: number;
};

const LIMITS_COLUMNS =
  "unlimited, plan, label, account, page, grace, storage_bytes AS storageBytes, repo_count AS repoCount, ci_seconds AS ciSeconds";

function fromLimitsRow(row: LimitsRow): Usage.Limits {
  return row.unlimited === 1
    ? { unlimited: true, plan: row.plan }
    : {
        unlimited: false,
        plan: row.plan,
        label: row.label,
        account: row.account,
        page: row.page,
        grace: row.grace,
        storageBytes: row.storageBytes,
        repoCount: row.repoCount,
        ciSeconds: row.ciSeconds,
      };
}

/** The payer's limits as last worked out; undefined when none has been written. */
function selectLimits(sql: SqlStorage): Usage.Limits | undefined {
  const row = sql
    .exec<LimitsRow>("SELECT " + LIMITS_COLUMNS + " FROM limits WHERE id = 1")
    .toArray()[0];
  return row === undefined ? undefined : fromLimitsRow(row);
}

/** The plan Account gave the payer; null when it gave none, so the default plan is its. */
function selectAssigned(sql: SqlStorage): string | null {
  return (
    sql
      .exec<{ assigned: string | null }>(
        "SELECT assigned FROM limits WHERE id = 1",
      )
      .toArray()[0]?.assigned ?? null
  );
}

function upsertLimits(
  sql: SqlStorage,
  assigned: string | null,
  limits: Usage.Limits,
): Usage.Limits {
  const capped = limits.unlimited
    ? {
        label: "",
        account: "",
        page: "",
        grace: 1,
        storageBytes: 0,
        repoCount: 0,
        ciSeconds: 0,
      }
    : limits;
  return fromLimitsRow(
    sql
      .exec<LimitsRow>(
        "INSERT INTO limits (id, assigned, unlimited, plan, label, account, page, grace, storage_bytes, repo_count, ci_seconds) " +
          "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET assigned = excluded.assigned, unlimited = excluded.unlimited, " +
          "plan = excluded.plan, label = excluded.label, account = excluded.account, page = excluded.page, grace = excluded.grace, storage_bytes = excluded.storage_bytes, " +
          "repo_count = excluded.repo_count, ci_seconds = excluded.ci_seconds RETURNING " +
          LIMITS_COLUMNS,
        assigned,
        limits.unlimited ? 1 : 0,
        limits.plan,
        capped.label,
        capped.account,
        capped.page,
        capped.grace,
        capped.storageBytes,
        capped.repoCount,
        capped.ciSeconds,
      )
      .one(),
  );
}

// ---- usage (the settled totals) ----

type TotalsRow = {
  readonly storageBytes: number;
  /** Images' share of storageBytes (usage_images). */
  readonly imageBytes: number;
  readonly repoCount: number;
};

const TOTALS_COLUMNS =
  "storage_bytes AS storageBytes, image_bytes AS imageBytes, repo_count AS repoCount";

function selectTotals(sql: SqlStorage): TotalsRow {
  return (
    sql
      .exec<TotalsRow>("SELECT " + TOTALS_COLUMNS + " FROM usage WHERE id = 1")
      .toArray()[0] ?? { storageBytes: 0, imageBytes: 0, repoCount: 0 }
  );
}

/** Add the deltas (which may be negative) to the totals, never below 0; returns the new totals. */
function addTotals(
  sql: SqlStorage,
  storageDelta: number,
  repoDelta: number,
): TotalsRow {
  return sql
    .exec<TotalsRow>(
      "INSERT INTO usage (id, storage_bytes, repo_count) VALUES (1, MAX(0, ?), MAX(0, ?)) " +
        "ON CONFLICT (id) DO UPDATE SET storage_bytes = MAX(0, storage_bytes + ?), repo_count = MAX(0, repo_count + ?) " +
        "RETURNING " +
        TOTALS_COLUMNS,
      storageDelta,
      repoDelta,
      storageDelta,
      repoDelta,
    )
    .one();
}

// ---- usage_images ----

/** The image bytes counted in a repository; 0 for none. */
function selectImageBytes(sql: SqlStorage, repoId: number): number {
  return (
    sql
      .exec<{ bytes: number }>(
        "SELECT bytes FROM usage_images WHERE repo_id = ?",
        repoId,
      )
      .toArray()[0]?.bytes ?? 0
  );
}

/** A repository's image bytes are now `bytes`; none leaves no row. */
function setImageBytes(sql: SqlStorage, repoId: number, bytes: number): void {
  if (bytes === 0)
    sql.exec("DELETE FROM usage_images WHERE repo_id = ?", repoId);
  else
    sql.exec(
      "INSERT INTO usage_images (repo_id, bytes) VALUES (?, ?) " +
        "ON CONFLICT (repo_id) DO UPDATE SET bytes = excluded.bytes",
      repoId,
      bytes,
    );
}

/** Add `delta` image bytes (which may be negative) to the totals; returns the new totals. */
function addImageTotals(sql: SqlStorage, delta: number): TotalsRow {
  return sql
    .exec<TotalsRow>(
      "INSERT INTO usage (id, storage_bytes, image_bytes) VALUES (1, MAX(0, ?1), MAX(0, ?1)) " +
        "ON CONFLICT (id) DO UPDATE SET storage_bytes = MAX(0, storage_bytes + ?1), " +
        "image_bytes = MAX(0, image_bytes + ?1) RETURNING " +
        TOTALS_COLUMNS,
      delta,
    )
    .one();
}

// ---- usage_periods ----

type PeriodRow = {
  readonly ciSeconds: number;
  readonly engineSeconds: number;
};

const PERIOD_COLUMNS =
  "ci_seconds AS ciSeconds, engine_seconds AS engineSeconds";

function selectPeriod(sql: SqlStorage, period: string): PeriodRow {
  return (
    sql
      .exec<PeriodRow>(
        "SELECT " + PERIOD_COLUMNS + " FROM usage_periods WHERE period = ?",
        period,
      )
      .toArray()[0] ?? { ciSeconds: 0, engineSeconds: 0 }
  );
}

function addCiSeconds(
  sql: SqlStorage,
  period: string,
  seconds: number,
): PeriodRow {
  return sql
    .exec<PeriodRow>(
      "INSERT INTO usage_periods (period, ci_seconds) VALUES (?, ?) " +
        "ON CONFLICT (period) DO UPDATE SET ci_seconds = ci_seconds + excluded.ci_seconds RETURNING " +
        PERIOD_COLUMNS,
      period,
      seconds,
    )
    .one();
}

function addEngineSeconds(
  sql: SqlStorage,
  period: string,
  seconds: number,
): PeriodRow {
  return sql
    .exec<PeriodRow>(
      "INSERT INTO usage_periods (period, engine_seconds) VALUES (?, ?) " +
        "ON CONFLICT (period) DO UPDATE SET engine_seconds = engine_seconds + excluded.engine_seconds RETURNING " +
        PERIOD_COLUMNS,
      period,
      seconds,
    )
    .one();
}

// ---- usage_repos ----

type RepoBytesRow = {
  readonly repoId: number;
  readonly bytes: number;
};

/**
 * Set a repository's bytes to the total it told, unless one told later is here already. → how much
 * they changed by.
 */
function setRepoBytes(
  sql: SqlStorage,
  repoId: number,
  stored: Usage.Stored,
): number {
  const had = sql
    .exec<{ bytes: number; at: number }>(
      "SELECT bytes, told_at AS at FROM usage_repos WHERE repo_id = ?",
      repoId,
    )
    .toArray()[0];
  if (had !== undefined && stored.at <= had.at) return 0;
  sql.exec(
    "INSERT INTO usage_repos (repo_id, bytes, told_at) VALUES (?1, ?2, ?3) " +
      "ON CONFLICT (repo_id) DO UPDATE SET bytes = ?2, told_at = ?3",
    repoId,
    stored.bytes,
    stored.at,
  );
  return stored.bytes - (had?.bytes ?? 0);
}

/** Forget a repository (a purge, a transfer out). → the bytes it counted. */
function deleteRepoBytes(sql: SqlStorage, repoId: number): number {
  return (
    sql
      .exec<{ bytes: number }>(
        "DELETE FROM usage_repos WHERE repo_id = ? RETURNING bytes",
        repoId,
      )
      .toArray()[0]?.bytes ?? 0
  );
}

/** The payer's `n` largest repositories by stored bytes (their names are the directory's). */
/** The largest by bytes, ties by id downward: the index's own order, so only these are read. */
function selectLargest(sql: SqlStorage, n: number): RepoBytesRow[] {
  return sql
    .exec<RepoBytesRow>(
      "SELECT repo_id AS repoId, bytes FROM usage_repos WHERE bytes > 0 ORDER BY bytes DESC, repo_id DESC LIMIT ?",
      n,
    )
    .toArray();
}

// ---- reservations ----

type ReservationRow = {
  readonly reservationId: number;
  readonly repoId: number;
  readonly bytes: number;
  readonly repo: number;
  readonly use: Usage.Use;
  readonly createdAt: number;
  readonly expiresAt: number;
};

const RESERVATION_COLUMNS =
  "reservation_id AS reservationId, repo_id AS repoId, bytes, repo, use_kind AS use, " +
  "created_at AS createdAt, expires_at AS expiresAt";

/**
 * What reservations hold, bytes and repository slots: a row however many are in flight. Those that
 * expired leave it as `releaseExpired` reaches them, which every reading of the meters does first.
 */
function selectReserved(sql: SqlStorage): {
  readonly bytes: number;
  readonly repos: number;
} {
  return sql
    .exec<{ bytes: number; repos: number }>(
      "SELECT bytes, repos FROM reserved_totals WHERE k = 1",
    )
    .one();
}

/** The total moves by what these held. Every write to `reservations` that changes `held` calls it. */
function moveReserved(
  sql: SqlStorage,
  rows: readonly { readonly bytes: number; readonly repo: number }[],
  sign: 1 | -1,
): void {
  if (rows.length === 0) return;
  sql.exec(
    "UPDATE reserved_totals SET bytes = bytes + ?, repos = repos + ? WHERE k = 1",
    sign * rows.reduce((sum, r) => sum + r.bytes, 0),
    sign * rows.reduce((sum, r) => sum + r.repo, 0),
  );
}

/** Up to `limit` reservations that expired at or before `now` stop holding; how many did. */
function releaseExpired(sql: SqlStorage, now: number, limit: number): number {
  const gone = sql
    .exec<{ bytes: number; repo: number }>(
      "UPDATE reservations SET held = 0 WHERE reservation_id IN " +
        "(SELECT reservation_id FROM reservations WHERE held = 1 AND expires_at <= ? ORDER BY expires_at LIMIT ?) " +
        "RETURNING bytes, repo",
      now,
      limit,
    )
    .toArray();
  moveReserved(sql, gone, -1);
  return gone.length;
}

/** How many projects are on their way from GitHub: of what's held, which is what's in flight. */
function countFetching(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM reservations WHERE held = 1 AND fetching = 1",
    )
    .one().n;
}

function insertReservation(
  sql: SqlStorage,
  r: {
    readonly reservationId: number;
    readonly repoId: number;
    readonly bytes: number;
    readonly repo: boolean;
    readonly use: Usage.Use;
    readonly fetching: boolean;
    readonly createdAt: number;
    readonly expiresAt: number;
  },
): ReservationRow {
  const held = sql
    .exec<ReservationRow>(
      "INSERT INTO reservations (reservation_id, repo_id, bytes, repo, use_kind, created_at, expires_at, fetching, held) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1) RETURNING " +
        RESERVATION_COLUMNS,
      r.reservationId,
      r.repoId,
      r.bytes,
      r.repo ? 1 : 0,
      r.use,
      r.createdAt,
      r.expiresAt,
      r.fetching ? 1 : 0,
    )
    .one();
  moveReserved(sql, [held], 1);
  return held;
}

/** Release a reservation; what it held, or undefined when it's gone (settled, or long expired). */
function deleteReservation(
  sql: SqlStorage,
  reservationId: number,
): ReservationRow | undefined {
  const row = sql
    .exec<ReservationRow & { held: number }>(
      "DELETE FROM reservations WHERE reservation_id = ? RETURNING held, " +
        RESERVATION_COLUMNS,
      reservationId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  if (row.held === 1) moveReserved(sql, [row], -1);
  const { held: _held, ...reservation } = row;
  return reservation;
}

/** Forget up to `limit` reservations that expired before `before`; returns how many. */
function pruneReservations(
  sql: SqlStorage,
  before: number,
  limit: number,
): number {
  const gone = sql
    .exec<{ held: number; bytes: number; repo: number }>(
      "DELETE FROM reservations WHERE reservation_id IN " +
        "(SELECT reservation_id FROM reservations WHERE expires_at < ? ORDER BY expires_at LIMIT ?) " +
        "RETURNING held, bytes, repo",
      before,
      limit,
    )
    .toArray();
  moveReserved(
    sql,
    gone.filter((r) => r.held === 1),
    -1,
  );
  return gone.length;
}

// ---- usage_applied ----

type AppliedKind = "settle" | "engine";

/** Record `id` as applied; false when it was before (so it isn't applied again). */
function insertApplied(
  sql: SqlStorage,
  kind: AppliedKind,
  id: string,
  at: number,
): boolean {
  return (
    sql
      .exec<{ id: string }>(
        "INSERT INTO usage_applied (kind, id, at) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO NOTHING RETURNING id",
        kind,
        id,
        at,
      )
      .toArray().length > 0
  );
}

/** Forget up to `limit` applied ids recorded before `before`; returns how many. */
function pruneApplied(sql: SqlStorage, before: number, limit: number): number {
  return sql
    .exec<{ id: string }>(
      "DELETE FROM usage_applied WHERE rowid IN (SELECT rowid FROM usage_applied WHERE at < ? LIMIT ?) RETURNING id",
      before,
      limit,
    )
    .toArray().length;
}

// ---- ci_charges ----

/** Record charge `chargeKey`; false when it was recorded before (so it isn't applied again). */
function insertCharge(
  sql: SqlStorage,
  chargeKey: string,
  period: string,
  seconds: number,
  at: number,
): boolean {
  return (
    sql
      .exec<{ chargeKey: string }>(
        "INSERT INTO ci_charges (charge_key, period, seconds, at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT (charge_key) DO NOTHING RETURNING charge_key AS chargeKey",
        chargeKey,
        period,
        seconds,
        at,
      )
      .toArray().length > 0
  );
}

/** Forget up to `limit` charge keys recorded before `before`; returns how many. */
function pruneCharges(sql: SqlStorage, before: number, limit: number): number {
  return sql
    .exec<{ chargeKey: string }>(
      "DELETE FROM ci_charges WHERE charge_key IN (SELECT charge_key FROM ci_charges WHERE at < ? LIMIT ?) " +
        "RETURNING charge_key AS chargeKey",
      before,
      limit,
    )
    .toArray().length;
}

// ---- ci_notices ----

/** Record the notice for `period` at `level`; false when it was recorded before (so it isn't sent again). */
function insertNotice(
  sql: SqlStorage,
  period: string,
  level: 80 | 100,
  at: number,
): boolean {
  return (
    sql
      .exec<{ level: number }>(
        "INSERT INTO ci_notices (period, level, at) VALUES (?, ?, ?) ON CONFLICT (period, level) DO NOTHING RETURNING level",
        period,
        level,
        at,
      )
      .toArray().length > 0
  );
}

/** Forget `period`'s notices above `level`, so each is sent again if it's crossed again; whether there were any. */
function deleteNoticesAbove(
  sql: SqlStorage,
  period: string,
  level: 0 | 80 | 100,
): boolean {
  return (
    sql
      .exec<{ level: number }>(
        "DELETE FROM ci_notices WHERE period = ? AND level > ? RETURNING level",
        period,
        level,
      )
      .toArray().length > 0
  );
}

export type { TotalsRow, PeriodRow, RepoBytesRow, ReservationRow, AppliedKind };
export {
  countFetching,
  migrations,
  selectAssigned,
  selectLimits,
  upsertLimits,
  selectRepositoryCap,
  upsertRepositoryCap,
  deleteNoticesAbove,
  selectTotals,
  selectImageBytes,
  setImageBytes,
  addImageTotals,
  addTotals,
  selectPeriod,
  addCiSeconds,
  addEngineSeconds,
  setRepoBytes,
  deleteRepoBytes,
  selectLargest,
  selectReserved,
  releaseExpired,
  insertReservation,
  deleteReservation,
  pruneReservations,
  insertApplied,
  pruneApplied,
  insertCharge,
  pruneCharges,
  insertNotice,
};
