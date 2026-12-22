// The boot aspect's one row: where a `container` runner's boot stands. Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0002 from "../../../migrations/runner-queue/boot/0002-tables.sql";
import migration0003 from "../../../migrations/runner-queue/boot/0003-limited.sql";
import migration0004 from "../../../migrations/runner-queue/boot/0004-ends-only.sql";
import type { Migration } from "@githost/lib/migrate";

const bootMigrations: readonly Migration[] = [
  { aspect: "boot", version: 2, name: "tables", sql: migration0002 },
  { aspect: "boot", version: 3, name: "limited", sql: migration0003 },
  { aspect: "boot", version: 4, name: "ends-only", sql: migration0004 },
];

type BootRow = {
  readonly askQueued: number;
  /** Since when a job has waited with nobody asking for work; null when none does. */
  readonly since: number | null;
  /** How many times the container was asked for since. */
  readonly asks: number;
  readonly lastError: string | null;
};

const COLUMNS = "ask_queued AS askQueued, since, asks, last_error AS lastError";

function selectBoot(sql: SqlStorage): BootRow {
  return (
    sql
      .exec<BootRow>("SELECT " + COLUMNS + " FROM boot WHERE k = 1")
      .toArray()[0] ?? { askQueued: 0, since: null, asks: 0, lastError: null }
  );
}

/** Set the ask's mark; whether it was unset (so the caller queues the one message). */
function markAsk(sql: SqlStorage): boolean {
  const before = selectBoot(sql).askQueued;
  sql
    .exec<BootRow>(
      "INSERT INTO boot (k, ask_queued) VALUES (1, 1) " +
        "ON CONFLICT (k) DO UPDATE SET ask_queued = 1 RETURNING " +
        COLUMNS,
    )
    .toArray();
  return before === 0;
}

function clearAsk(sql: SqlStorage): void {
  sql
    .exec<BootRow>(
      "UPDATE boot SET ask_queued = 0 WHERE k = 1 RETURNING " + COLUMNS,
    )
    .toArray();
}

/** The container is about to be asked for: counted, and the wait begun if it hadn't. */
function countAsk(sql: SqlStorage, now: number): BootRow {
  return sql
    .exec<BootRow>(
      "INSERT INTO boot (k, since, asks) VALUES (1, ?, 1) ON CONFLICT (k) DO UPDATE SET " +
        "since = coalesce(since, excluded.since), asks = asks + 1 RETURNING " +
        COLUMNS,
      now,
    )
    .one();
}

/** How the last ask went: null when the container is up and none before it failed. */
function recordAnswer(sql: SqlStorage, error: string | null): void {
  sql
    .exec<BootRow>(
      "UPDATE boot SET last_error = ? WHERE k = 1 RETURNING " + COLUMNS,
      error,
    )
    .toArray();
}

/** Nothing waits for the container any more: it asked for work, or there's none. */
function settle(sql: SqlStorage): void {
  sql
    .exec<BootRow>(
      "UPDATE boot SET since = NULL, asks = 0, last_error = NULL " +
        "WHERE k = 1 AND since IS NOT NULL RETURNING " +
        COLUMNS,
    )
    .toArray();
}

/** A wait for a place isn't a wait for the container: it starts again, so it's never given up on. */
function restartWait(sql: SqlStorage, now: number): void {
  sql
    .exec<BootRow>(
      "UPDATE boot SET since = ? WHERE k = 1 RETURNING " + COLUMNS,
      now,
    )
    .toArray();
}

/** Until when the container holds a place among its owner's agents running at once; null for none. */
function selectPlaceUntil(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ placeUntil: number | null }>(
        "SELECT place_until AS placeUntil FROM boot WHERE k = 1",
      )
      .toArray()[0]?.placeUntil ?? null
  );
}

/** What the Tenant answered of its place: until when it has one, and when the month's limit is reached. */
function setPlace(
  sql: SqlStorage,
  until: number | null,
  limitedAt: number | null,
): void {
  sql
    .exec(
      "INSERT INTO boot (k, place_until, limited_at) VALUES (1, ?, ?) " +
        "ON CONFLICT (k) DO UPDATE SET place_until = excluded.place_until, " +
        "limited_at = excluded.limited_at RETURNING k",
      until,
      limitedAt,
    )
    .toArray();
}

/** When its owner's cloud machines reach the month's limit, ms, past or to come; null: not this month. */
function selectLimitedAt(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ limitedAt: number | null }>(
        "SELECT limited_at AS limitedAt FROM boot WHERE k = 1",
      )
      .toArray()[0]?.limitedAt ?? null
  );
}

/** Whether its container may be handed only what ends something, until the Tenant lets more start. */
function isEndsOnly(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM boot WHERE k = 1 AND ends_only = 1").toArray()
      .length > 0
  );
}

function setEndsOnly(sql: SqlStorage, on: boolean): void {
  sql
    .exec(
      "INSERT INTO boot (k, ends_only) VALUES (1, ?) " +
        "ON CONFLICT (k) DO UPDATE SET ends_only = excluded.ends_only " +
        "WHERE ends_only != excluded.ends_only RETURNING k",
      on ? 1 : 0,
    )
    .toArray();
}

export type { BootRow as Row };
export {
  isEndsOnly,
  setEndsOnly,
  bootMigrations as migrations,
  clearAsk,
  countAsk,
  markAsk,
  recordAnswer,
  restartWait,
  selectBoot as select,
  selectLimitedAt,
  selectPlaceUntil,
  setPlace,
  settle,
};
