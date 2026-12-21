// The places aspect's tables (migrations/places/), and the only code that reads or writes them. Each
// statement names its kind, so jobs and sessions never count against each other.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/places/0001-places.sql";
import migration0002 from "../../../migrations/places/0002-counts.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Places from "./places.ts";

const migrations: readonly Migration[] = [
  { aspect: "places", version: 1, name: "places", sql: migration0001 },
  { aspect: "places", version: 2, name: "counts", sql: migration0002 },
];

/** `kind`'s counts move: places held and places wanted (place_counts), with the rows that moved them. */
function bump(
  sql: SqlStorage,
  kind: Places.Kind,
  taken: number,
  wanted: number,
): void {
  if (taken === 0 && wanted === 0) return;
  sql.exec(
    "UPDATE place_counts SET taken = taken + ?, wanted = wanted + ? WHERE kind = ?",
    taken,
    wanted,
    kind,
  );
}

/** The operator's number for `kind`; undefined while it's the default. */
function selectLimit(sql: SqlStorage, kind: Places.Kind): number | undefined {
  return sql
    .exec<{ places: number }>(
      "SELECT places FROM place_limits WHERE kind = ?",
      kind,
    )
    .toArray()[0]?.places;
}

function putLimit(sql: SqlStorage, set: Places.Set): void {
  if (set.places === null)
    sql.exec("DELETE FROM place_limits WHERE kind = ?", set.kind);
  else
    sql.exec(
      "INSERT INTO place_limits (kind, places) VALUES (?, ?) " +
        "ON CONFLICT (kind) DO UPDATE SET places = excluded.places",
      set.kind,
      set.places,
    );
}

/**
 * Up to `limit` of the places nobody renewed in time go, the longest run out first: the holders whose
 * places they were. Bounded, so however many ran out together one call removes a fixed number.
 */
function dropLapsed(
  sql: SqlStorage,
  kind: Places.Kind,
  now: number,
  limit: number,
): string[] {
  const gone = sql
    .exec<{ holder: string }>(
      "DELETE FROM places WHERE (kind, holder, name) IN " +
        "(SELECT kind, holder, name FROM places WHERE kind = ? AND until <= ? ORDER BY until LIMIT ?) " +
        "RETURNING holder",
      kind,
      now,
      limit,
    )
    .toArray()
    .map((r) => r.holder);
  bump(sql, kind, -gone.length, 0);
  return gone;
}

/** The names `holder` has places for. */
function selectHeld(
  sql: SqlStorage,
  kind: Places.Kind,
  holder: string,
): string[] {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM places WHERE kind = ? AND holder = ?",
      kind,
      holder,
    )
    .toArray()
    .map((r) => r.name);
}

/** The holder's places become exactly `names`, each until `until`. One statement each way, however many. */
function putHeld(
  sql: SqlStorage,
  kind: Places.Kind,
  holder: string,
  names: readonly string[],
  until: number,
): void {
  const list = JSON.stringify(names);
  const before = countHeld(sql, kind, holder);
  sql.exec(
    "DELETE FROM places WHERE kind = ? AND holder = ? AND name NOT IN (SELECT value FROM json_each(?))",
    kind,
    holder,
    list,
  );
  sql.exec(
    "INSERT INTO places (kind, holder, name, until) SELECT ?, ?, value, ? FROM json_each(?) WHERE true " +
      "ON CONFLICT (kind, holder, name) DO UPDATE SET until = excluded.until",
    kind,
    holder,
    until,
    list,
  );
  bump(sql, kind, new Set(names).size - before, 0);
}

/** How many places `holder` has: its own, as many as it names (MAX_NAMES). */
function countHeld(sql: SqlStorage, kind: Places.Kind, holder: string): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM places WHERE kind = ? AND holder = ?",
      kind,
      holder,
    )
    .one().n;
}

/**
 * How many places are held, `except` holder's left out: a row, however many. Places that ran out count
 * until they're taken out, which every ask does first (places-ops.ts LAPSE) and the queue finishes.
 */
function countTaken(
  sql: SqlStorage,
  kind: Places.Kind,
  except: string | null,
): number {
  const taken = sql
    .exec<{ taken: number }>(
      "SELECT taken FROM place_counts WHERE kind = ?",
      kind,
    )
    .one().taken;
  return except === null ? taken : taken - countHeld(sql, kind, except);
}

function selectWait(
  sql: SqlStorage,
  kind: Places.Kind,
  holder: string,
): { readonly since: number } | undefined {
  return sql
    .exec<{ since: number }>(
      "SELECT since FROM place_waits WHERE kind = ? AND holder = ?",
      kind,
      holder,
    )
    .toArray()[0];
}

interface PlaceWait {
  readonly kind: Places.Kind;
  readonly holder: string;
  readonly wanted: number;
  readonly since: number;
  readonly askedAt: number;
}

function putWait(sql: SqlStorage, w: PlaceWait): void {
  const was = selectWanted(sql, w.kind, w.holder);
  sql.exec(
    "INSERT INTO place_waits (kind, holder, wanted, since, asked_at, told_at) VALUES (?, ?, ?, ?, ?, NULL) " +
      "ON CONFLICT (kind, holder) DO UPDATE SET wanted = excluded.wanted, since = excluded.since, " +
      "asked_at = excluded.asked_at, told_at = NULL",
    w.kind,
    w.holder,
    w.wanted,
    w.since,
    w.askedAt,
  );
  bump(sql, w.kind, 0, w.wanted - was);
}

/** How many `holder` waits for; 0 when it doesn't. */
function selectWanted(
  sql: SqlStorage,
  kind: Places.Kind,
  holder: string,
): number {
  return (
    sql
      .exec<{ wanted: number }>(
        "SELECT wanted FROM place_waits WHERE kind = ? AND holder = ?",
        kind,
        holder,
      )
      .toArray()[0]?.wanted ?? 0
  );
}

function dropWait(sql: SqlStorage, kind: Places.Kind, holder: string): void {
  const gone = sql
    .exec<{ wanted: number }>(
      "DELETE FROM place_waits WHERE kind = ? AND holder = ? RETURNING wanted",
      kind,
      holder,
    )
    .toArray();
  bump(sql, kind, 0, -gone.reduce((sum, w) => sum + w.wanted, 0));
}

/** Up to `limit` waits not asked about since `before`, the quietest first: whoever it was is gone. */
function dropQuiet(
  sql: SqlStorage,
  kind: Places.Kind,
  before: number,
  limit: number,
): void {
  const gone = sql
    .exec<{ wanted: number }>(
      "DELETE FROM place_waits WHERE (kind, holder) IN (SELECT kind, holder FROM place_waits " +
        "WHERE kind = ? AND asked_at <= ? ORDER BY asked_at LIMIT ?) RETURNING wanted",
      kind,
      before,
      limit,
    )
    .toArray();
  bump(sql, kind, 0, -gone.reduce((sum, w) => sum + w.wanted, 0));
}

/**
 * Up to `limit` waits told of a place at or before `told` that haven't asked since, the longest told
 * first: offered a place and didn't come, they leave the line, and one that asks later starts at its back.
 */
function dropPassed(
  sql: SqlStorage,
  kind: Places.Kind,
  told: number,
  limit: number,
): void {
  const gone = sql
    .exec<{ wanted: number }>(
      "DELETE FROM place_waits WHERE (kind, holder) IN (SELECT kind, holder FROM place_waits " +
        "WHERE kind = ? AND told_at <= ? AND asked_at < told_at ORDER BY told_at LIMIT ?) RETURNING wanted",
      kind,
      told,
      limit,
    )
    .toArray();
  bump(sql, kind, 0, -gone.reduce((sum, w) => sum + w.wanted, 0));
}

/** Still in line: not told yet, or told so lately that its ask may be on its way (told after `told`). */
const IN_LINE = "(told_at IS NULL OR told_at > ?)";

/**
 * How many places those who have waited since before `since` want, `holder` left out, reading at most
 * `ahead` of them in line order; undefined when more than that wait ahead, so it waits its turn.
 */
function wantedBefore(
  sql: SqlStorage,
  p: {
    readonly kind: Places.Kind;
    readonly holder: string;
    readonly since: number;
    readonly told: number;
    readonly ahead: number;
  },
): number | undefined {
  const rows = sql
    .exec<{ wanted: number; inLine: number }>(
      "SELECT wanted, " +
        IN_LINE +
        " AS inLine FROM place_waits WHERE kind = ? AND since < ? AND holder != ? " +
        "ORDER BY since LIMIT ?",
      p.told,
      p.kind,
      p.since,
      p.holder,
      p.ahead + 1,
    )
    .toArray();
  if (rows.length > p.ahead) return undefined;
  return rows.reduce((sum, r) => sum + (r.inLine === 1 ? r.wanted : 0), 0);
}

/** The `most` holders that have waited longest and weren't told since they asked, `except` left out, marked told. */
function takeUntold(
  sql: SqlStorage,
  kind: Places.Kind,
  most: number,
  except: string | null,
  now: number,
): string[] {
  return sql
    .exec<{ holder: string }>(
      "UPDATE place_waits SET told_at = ? WHERE kind = ? AND holder IN (SELECT holder FROM place_waits " +
        "WHERE kind = ? AND told_at IS NULL AND holder IS NOT ? ORDER BY since, holder LIMIT ?) RETURNING holder",
      now,
      kind,
      kind,
      except,
      most,
    )
    .toArray()
    .map((r) => r.holder);
}

/** How many places those who wait want, every holder's together: a row. */
function countWaiting(sql: SqlStorage, kind: Places.Kind): number {
  return sql
    .exec<{ wanted: number }>(
      "SELECT wanted FROM place_counts WHERE kind = ?",
      kind,
    )
    .one().wanted;
}

export type { PlaceWait as Wait };
export {
  countTaken,
  countWaiting,
  dropLapsed,
  dropPassed,
  dropQuiet,
  dropWait,
  migrations,
  putHeld,
  putLimit,
  putWait,
  selectHeld,
  selectLimit,
  selectWait,
  takeUntold,
  wantedBefore,
};
