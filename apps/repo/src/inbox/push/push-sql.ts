// The push aspect's tables (devices, push_queue, looking, stats, push_state). Only this module
// writes them; slots' settle calls `queue` and `count`, mutes calls `dropKey` and `dropRepo`.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0002 from "../../../migrations/push/0002-tables.sql";
import migration0003 from "../../../migrations/push/0003-looking.sql";
import type { Migration } from "@githost/lib/migrate";
import type { Push, PushAddress } from "../inbox-context.ts";
import type { MarkSpec } from "../inbox-marks.ts";
import type * as Inbox from "../inbox.ts";

const pushMigrations: readonly Migration[] = [
  { aspect: "push", version: 2, name: "tables", sql: migration0002 },
  {
    aspect: "push",
    version: 3,
    name: "looking",
    sql: migration0003,
  },
];

/** push/drain's mark. */
const DRAIN_MARK: MarkSpec = { table: "push_state", column: "drain_at" };

/** Hours of counters kept: a week. */
const STATS_HOURS = 168;
const HOUR_MS = 3_600_000;

// ---- devices ----

type DeviceRow = {
  readonly deviceId: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly name: string;
  readonly quietStart: number | null;
  readonly quietEnd: number | null;
  readonly quietZone: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
};

const DEVICE_COLUMNS =
  "device_id AS deviceId, endpoint, p256dh, auth, name, quiet_start AS quietStart, " +
  "quiet_end AS quietEnd, quiet_zone AS quietZone, created_at AS createdAt, last_used_at AS lastUsedAt";

/** A device as the Inbox holds it: the contract's Device, and the address it's reached at. */
interface StoredDevice {
  readonly device: Inbox.Device;
  readonly address: PushAddress;
}

/** The push service's host, for the reader; never the endpoint. */
function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "";
  }
}

function deviceOf(r: DeviceRow): StoredDevice {
  const quiet: Inbox.Quiet | null =
    r.quietStart === null || r.quietEnd === null || r.quietZone === null
      ? null
      : { start: r.quietStart, end: r.quietEnd, zone: r.quietZone };
  return {
    device: {
      deviceId: r.deviceId,
      name: r.name,
      channel: "webpush",
      pushService: hostOf(r.endpoint),
      quiet,
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt,
    },
    address: { endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth },
  };
}

function listDevices(sql: SqlStorage): StoredDevice[] {
  return sql
    .exec<DeviceRow>(
      "SELECT " +
        DEVICE_COLUMNS +
        " FROM devices ORDER BY created_at, device_id",
    )
    .toArray()
    .map(deviceOf);
}

function selectDevice(
  sql: SqlStorage,
  deviceId: string,
): StoredDevice | undefined {
  const r = sql
    .exec<DeviceRow>(
      "SELECT " + DEVICE_COLUMNS + " FROM devices WHERE device_id = ?",
      deviceId,
    )
    .toArray()[0];
  return r === undefined ? undefined : deviceOf(r);
}

function selectDeviceByEndpoint(
  sql: SqlStorage,
  endpoint: string,
): StoredDevice | undefined {
  const r = sql
    .exec<DeviceRow>(
      "SELECT " + DEVICE_COLUMNS + " FROM devices WHERE endpoint = ?",
      endpoint,
    )
    .toArray()[0];
  return r === undefined ? undefined : deviceOf(r);
}

function countDevices(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM devices").one().n;
}

/** Write a device whole (insert, or replace the row with this id). */
function upsertDevice(
  sql: SqlStorage,
  d: {
    readonly deviceId: string;
    readonly address: PushAddress;
    readonly name: string;
    readonly quiet: Inbox.Quiet | null;
    readonly createdAt: number;
    readonly lastUsedAt: number | null;
  },
): StoredDevice {
  return deviceOf(
    sql
      .exec<DeviceRow>(
        "INSERT INTO devices (device_id, endpoint, p256dh, auth, name, quiet_start, quiet_end, quiet_zone, created_at, last_used_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET endpoint = excluded.endpoint, " +
          "p256dh = excluded.p256dh, auth = excluded.auth, name = excluded.name, quiet_start = excluded.quiet_start, " +
          "quiet_end = excluded.quiet_end, quiet_zone = excluded.quiet_zone RETURNING " +
          DEVICE_COLUMNS,
        d.deviceId,
        d.address.endpoint,
        d.address.p256dh,
        d.address.auth,
        d.name,
        d.quiet?.start ?? null,
        d.quiet?.end ?? null,
        d.quiet?.zone ?? null,
        d.createdAt,
        d.lastUsedAt,
      )
      .one(),
  );
}

/** Remove a device and what was waiting for it. Whether there was one. */
function deleteDevice(sql: SqlStorage, deviceId: string): boolean {
  sql
    .exec("DELETE FROM push_queue WHERE device_id = ? RETURNING key", deviceId)
    .toArray();
  return (
    sql
      .exec(
        "DELETE FROM devices WHERE device_id = ? RETURNING device_id",
        deviceId,
      )
      .toArray().length > 0
  );
}

function touchDevice(sql: SqlStorage, deviceId: string, now: number): void {
  sql
    .exec(
      "UPDATE devices SET last_used_at = ? WHERE device_id = ? RETURNING device_id",
      now,
      deviceId,
    )
    .toArray();
}

/** What waited for the old quiet hours is judged again at the next drain. */
function requeueDevice(sql: SqlStorage, deviceId: string): void {
  sql
    .exec(
      "UPDATE push_queue SET due = 0 WHERE device_id = ? AND attempts = 0 RETURNING key",
      deviceId,
    )
    .toArray();
}

// ---- the queue ----

/** Rows a device's queue keeps; past it the oldest go (a summary would only count them). */
const QUEUE_PER_DEVICE = 50;

/** One row per device and subject, replacing the one waiting. */
function queuePush(
  sql: SqlStorage,
  deviceId: string,
  repoId: number | null,
  p: Push,
  due: number,
  expiresAt: number,
): void {
  sql
    .exec(
      "INSERT INTO push_queue (device_id, key, repo_id, thread_id, title, body, url, at, due, expires_at, attempts) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT (device_id, key) DO UPDATE SET " +
        "thread_id = excluded.thread_id, title = excluded.title, body = excluded.body, url = excluded.url, " +
        "at = excluded.at, due = excluded.due, expires_at = excluded.expires_at, attempts = 0 RETURNING key",
      deviceId,
      p.key,
      repoId,
      p.threadId,
      p.title,
      p.body,
      p.url,
      p.at,
      due,
      expiresAt,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM push_queue WHERE device_id = ? AND key NOT IN (" +
        "SELECT key FROM push_queue WHERE device_id = ? ORDER BY due DESC, key DESC LIMIT ?) RETURNING key",
      deviceId,
      deviceId,
      QUEUE_PER_DEVICE,
    )
    .toArray();
}

/** A new mute covers these: what was queued never goes. */
function dropKey(sql: SqlStorage, key: string): void {
  sql.exec("DELETE FROM push_queue WHERE key = ? RETURNING key", key).toArray();
}

function dropRepo(sql: SqlStorage, repoId: number): void {
  sql
    .exec("DELETE FROM push_queue WHERE repo_id = ? RETURNING key", repoId)
    .toArray();
}

/** The pushes waiting for a subject say what its line says now (an edit, a delete): when they go doesn't move. */
function rewritePushes(sql: SqlStorage, p: Push): void {
  sql
    .exec(
      "UPDATE push_queue SET title = ?, body = ? WHERE device_id IN (SELECT device_id FROM devices) AND key = ? AND thread_id = ? RETURNING key",
      p.title,
      p.body,
      p.key,
      p.threadId,
    )
    .toArray();
}

/**
 * The drain's own guards: muted since queued (by any path), read or done since it settled, or past its
 * expiry; or an account notice whose line has said something newer, which had its own push if it asked for one.
 * None of them is sent.
 */
function dropStale(sql: SqlStorage, now: number): void {
  sql
    .exec(
      "DELETE FROM push_queue WHERE expires_at <= ? OR EXISTS (SELECT 1 FROM mutes m WHERE " +
        "(m.until IS NULL OR m.until > ?) AND ((m.kind = 'repo' AND m.target = CAST(push_queue.repo_id AS TEXT)) " +
        "OR (m.kind IN ('thread', 'subject') AND m.target = push_queue.key))) " +
        "OR EXISTS (SELECT 1 FROM threads t WHERE t.thread_id = push_queue.thread_id AND (t.unread = 0 OR t.done = 1 " +
        "OR (t.repo_id IS NULL AND t.key LIKE 'account|%' AND t.updated_at > push_queue.at))) " +
        "RETURNING key",
      now,
      now,
    )
    .toArray();
}

/** A push about what its owner is looking at waits until they've looked away: read by then, it isn't sent. */
function holdViewed(sql: SqlStorage, now: number): void {
  sql
    .exec(
      "UPDATE push_queue SET due = v.until FROM looking v WHERE v.key = push_queue.key AND v.until > ? AND push_queue.due <= ? RETURNING push_queue.key",
      now,
      now,
    )
    .toArray();
}

/** Devices with pushes due by `now`, earliest first, at most `limit`, and how many each. */
function readyDevices(
  sql: SqlStorage,
  now: number,
  limit: number,
): { readonly deviceId: string; readonly n: number }[] {
  return sql
    .exec<{ deviceId: string; n: number }>(
      "SELECT device_id AS deviceId, COUNT(*) AS n FROM push_queue WHERE due <= ? " +
        "GROUP BY device_id ORDER BY MIN(due), device_id LIMIT ?",
      now,
      limit,
    )
    .toArray();
}

type QueuedRow = {
  readonly key: string;
  readonly threadId: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly at: number;
  readonly attempts: number;
};

/** A device's due pushes, oldest first (newest first for a summary's titles), at most `limit`. */
function duePushes(
  sql: SqlStorage,
  deviceId: string,
  now: number,
  limit: number,
  newest: boolean,
): QueuedRow[] {
  return sql
    .exec<QueuedRow>(
      "SELECT key, thread_id AS threadId, title, body, url, at, attempts FROM push_queue " +
        "WHERE device_id = ? AND due <= ? ORDER BY " +
        (newest ? "due DESC, key DESC" : "due, key") +
        " LIMIT ?",
      deviceId,
      now,
      limit,
    )
    .toArray();
}

/** Hold a device's due pushes until its quiet hours end. */
function holdDevice(
  sql: SqlStorage,
  deviceId: string,
  now: number,
  until: number,
): void {
  sql
    .exec(
      "UPDATE push_queue SET due = ? WHERE device_id = ? AND due <= ? RETURNING key",
      until,
      deviceId,
      now,
    )
    .toArray();
}

/** Sent or refused: these rows go (one key, or every due row for a summary). */
function deletePushes(
  sql: SqlStorage,
  deviceId: string,
  key: string | null,
  now: number,
): void {
  sql
    .exec(
      "DELETE FROM push_queue WHERE device_id = ? AND (? IS NULL OR key = ?) AND (? IS NOT NULL OR due <= ?) RETURNING key",
      deviceId,
      key,
      key,
      key,
      now,
    )
    .toArray();
}

/** A push service asked to wait: the rows try again at `due`, or go after `maxAttempts`. */
function retryPushes(
  sql: SqlStorage,
  deviceId: string,
  key: string | null,
  now: number,
  due: number,
  maxAttempts: number,
): void {
  const where =
    "device_id = ? AND (? IS NULL OR key = ?) AND (? IS NOT NULL OR due <= ?)";
  sql
    .exec(
      "DELETE FROM push_queue WHERE " +
        where +
        " AND attempts + 1 >= ? RETURNING key",
      deviceId,
      key,
      key,
      key,
      now,
      maxAttempts,
    )
    .toArray();
  sql
    .exec(
      "UPDATE push_queue SET attempts = attempts + 1, due = ? WHERE " +
        where +
        " RETURNING key",
      due,
      deviceId,
      key,
      key,
      key,
      now,
    )
    .toArray();
}

function nextPushDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>("SELECT MIN(due) AS due FROM push_queue")
    .one().due;
}

// ---- presence ----

/** The account looks at a subject until `until`; rows past their end go. */
function markViewing(
  sql: SqlStorage,
  key: string,
  until: number,
  now: number,
): void {
  sql.exec("DELETE FROM looking WHERE until <= ? RETURNING key", now).toArray();
  sql
    .exec(
      "INSERT INTO looking (key, until) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET until = excluded.until RETURNING key",
      key,
      until,
    )
    .toArray();
}

/** They've looked away: the pushes that waited for it are due at once. How many. */
function lookAway(sql: SqlStorage, key: string, now: number): number {
  sql.exec("DELETE FROM looking WHERE key = ? RETURNING key", key).toArray();
  return sql
    .exec(
      "UPDATE push_queue SET due = ? WHERE device_id IN (SELECT device_id FROM devices) AND key = ? AND due > ? RETURNING key",
      now,
      key,
      now,
    )
    .toArray().length;
}

// ---- stats ----

/**
 * An hour's counters: `delivered`, a slot that rang in the Inbox (one subject); `pushes`, a push
 * sent to a device, and `pushed`, the subjects it carried; `takes`, a session's take of a delivery,
 * and `taken`, its subjects; `nil`, a slot that settled to nothing; `fold`, a change folded into
 * an unread thread without ringing.
 */
type Counter =
  | "delivered"
  | "pushed"
  | "pushes"
  | "taken"
  | "takes"
  | "nil"
  | "fold";

/**
 * Add to this hour's counters, in one write. The hours past the week are forgotten when an hour's row
 * is new: its first counter then holds no more than was just added.
 */
function countStats(
  sql: SqlStorage,
  add: Readonly<Partial<Record<Counter, number>>>,
  now: number,
): void {
  const added = Object.entries(add).filter(([, n]) => n > 0);
  const lead = added[0];
  if (lead === undefined) return;
  const hour = Math.floor(now / HOUR_MS);
  const names = added.map(([what]) => what);
  const first = sql
    .exec<{ readonly n: number }>(
      "INSERT INTO stats (hour, " +
        names.join(", ") +
        ") VALUES (?" +
        ", ?".repeat(names.length) +
        ") ON CONFLICT (hour) DO UPDATE SET " +
        names
          .map((what) => what + " = " + what + " + excluded." + what)
          .join(", ") +
        " RETURNING " +
        lead[0] +
        " AS n",
      hour,
      ...added.map(([, n]) => n),
    )
    .one().n;
  if (first <= lead[1])
    sql
      .exec(
        "DELETE FROM stats WHERE hour <= ? RETURNING hour",
        hour - STATS_HOURS,
      )
      .toArray();
}

/**
 * The last `hours` hours (1 to STATS_HOURS) that counted anything, oldest first; `hour` is the
 * hour's start.
 */
function readStats(
  sql: SqlStorage,
  hours: number,
  now: number,
): Inbox.StatsHour[] {
  const from =
    Math.floor(now / HOUR_MS) - Math.min(Math.max(hours, 1), STATS_HOURS) + 1;
  return sql
    .exec<Inbox.StatsHour & Record<string, number>>(
      "SELECT hour * ? AS hour, delivered, pushed, pushes, taken, takes, nil, fold FROM stats WHERE hour >= ? ORDER BY hour",
      HOUR_MS,
      from,
    )
    .toArray()
    .map((r) => ({
      hour: r.hour,
      delivered: r.delivered,
      pushed: r.pushed,
      pushes: r.pushes,
      taken: r.taken,
      takes: r.takes,
      nil: r.nil,
      fold: r.fold,
    }));
}

export type { Counter, QueuedRow, StoredDevice };
export { STATS_HOURS };
export {
  DRAIN_MARK,
  countDevices,
  countStats as count,
  deleteDevice,
  deletePushes,
  dropKey,
  dropRepo,
  dropStale,
  holdViewed,
  lookAway,
  duePushes,
  holdDevice,
  listDevices,
  markViewing,
  nextPushDue,
  pushMigrations as migrations,
  queuePush,
  readStats,
  readyDevices,
  requeueDevice,
  retryPushes,
  rewritePushes,
  selectDevice,
  selectDeviceByEndpoint,
  touchDevice,
  upsertDevice,
};
