// The webhooks tables, on a repository's object or its organization's (webhooks-keep.ts): hooks, at most MAX_HOOKS, and their delivery log, newest first, at most
// KEEP_DELIVERIES good and as many failed per hook, and none older than DELIVERY_KEEP_MS (pruned as each delivery is
// recorded, and never shown once past it). Every statement reads or writes a bounded set of rows.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import type { Migration } from "@githost/lib/migrate";
import migration0003 from "../../migrations/webhooks/0003-tables.sql";
import migration0004 from "../../migrations/webhooks/0004-logged.sql";
import migration0005 from "../../migrations/webhooks/0005-repo.sql";
import migration0006 from "../../migrations/webhooks/0006-failed.sql";
import type * as Repo from "../repo/repo.ts";
import type * as Webhooks from "./webhooks.ts";
import {
  ASKS_PER_HOUR,
  DELIVERY_KEEP_MS,
  FAILING_FOR_MS,
  KEEP_DELIVERIES,
  OFF_AFTER_FAILURES,
  MAX_HOOKS,
  MAX_STORED_BODY,
} from "./webhooks.ts";

const webhooksMigrations: readonly Migration[] = [
  { aspect: "webhooks", version: 3, name: "tables", sql: migration0003 },
  { aspect: "webhooks", version: 4, name: "logged", sql: migration0004 },
  { aspect: "webhooks", version: 5, name: "repo", sql: migration0005 },
  { aspect: "webhooks", version: 6, name: "failed", sql: migration0006 },
];

/**
 * The most of a hook's oldest deliveries of a kind, good or failed, that one recorded looks at for being past DELIVERY_KEEP_MS: a
 * log left quiet for a month clears over its next few, and no read shows them meanwhile.
 */
const TRIM_AGED = 8;

type WebhookRow = {
  readonly webhookId: number;
  readonly active: number;
  readonly events: string;
  readonly url: string;
  readonly contentType: string;
  readonly insecureSsl: number;
  readonly secret: string | null;
  readonly lastCode: number | null;
  readonly lastStatus: string;
  readonly lastMessage: string | null;
  readonly lastFailedAt: number | null;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const HOOK_COLUMNS =
  "webhook_id AS webhookId, active, events, url, content_type AS contentType, insecure_ssl AS insecureSsl, " +
  "secret, last_code AS lastCode, last_status AS lastStatus, last_message AS lastMessage, last_failed_at AS lastFailedAt, version, " +
  "created_at AS createdAt, updated_at AS updatedAt";

/** A stored hook: its value, and its sealed secret (null: none). */
interface StoredHook {
  readonly val: Webhooks.Val;
  readonly sealedSecret: string | null;
}

function strings(text: string): string[] {
  const v: unknown = JSON.parse(text);
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
}

const lastStatusOf = (s: string): Webhooks.LastResponse["status"] =>
  s === "active" || s === "failed" ? s : "unused";

function fromWebhookRow(r: WebhookRow): StoredHook {
  return {
    val: {
      webhookId: r.webhookId,
      name: "web",
      active: r.active !== 0,
      events: strings(r.events),
      config: {
        url: r.url,
        contentType: r.contentType === "form" ? "form" : "json",
        insecureSsl: r.insecureSsl !== 0,
        hasSecret: r.secret !== null,
      },
      lastResponse: {
        code: r.lastCode,
        status: lastStatusOf(r.lastStatus),
        message: r.lastMessage,
      },
      lastFailedAt: r.lastFailedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      version: String(r.version),
    },
    sealedSecret: r.secret,
  };
}

/** Every hook, oldest first: at most MAX_HOOKS. */
function listHooks(sql: SqlStorage): StoredHook[] {
  return sql
    .exec<WebhookRow>(
      "SELECT " + HOOK_COLUMNS + " FROM webhooks ORDER BY webhook_id LIMIT ?",
      MAX_HOOKS,
    )
    .toArray()
    .map(fromWebhookRow);
}

function selectHook(
  sql: SqlStorage,
  webhookId: number,
): StoredHook | undefined {
  const r = sql
    .exec<WebhookRow>(
      "SELECT " + HOOK_COLUMNS + " FROM webhooks WHERE webhook_id = ?",
      webhookId,
    )
    .toArray()[0];
  return r === undefined ? undefined : fromWebhookRow(r);
}

function countHooks(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhooks").one().n;
}

/** What a hook is set to: a write's result, every field given. */
interface HookFields {
  readonly active: boolean;
  readonly events: readonly string[];
  readonly url: string;
  readonly contentType: "json" | "form";
  readonly insecureSsl: boolean;
  /** Sealed; null: none. */
  readonly sealedSecret: string | null;
}

function insertHook(sql: SqlStorage, f: HookFields, now: Repo.Millis): number {
  return sql
    .exec<{ id: number }>(
      "INSERT INTO webhooks (active, events, url, content_type, insecure_ssl, secret, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING webhook_id AS id",
      f.active ? 1 : 0,
      JSON.stringify(f.events),
      f.url,
      f.contentType,
      f.insecureSsl ? 1 : 0,
      f.sealedSecret,
      now,
      now,
    )
    .one().id;
}

function updateHook(
  sql: SqlStorage,
  webhookId: number,
  f: HookFields,
  now: Repo.Millis,
): void {
  sql.exec(
    // Changed by its admin: whatever turned it off is theirs to have fixed, so its failures start over.
    "UPDATE webhooks SET active = ?, events = ?, url = ?, content_type = ?, insecure_ssl = ?, secret = ?, " +
      "failures = 0, failing_since = NULL, version = version + 1, updated_at = ? WHERE webhook_id = ?",
    f.active ? 1 : 0,
    JSON.stringify(f.events),
    f.url,
    f.contentType,
    f.insecureSsl ? 1 : 0,
    f.sealedSecret,
    now,
    webhookId,
  );
}

/** Delete a hook and its log (at most KEEP_DELIVERIES rows of each kind). Whether it was there. */
function deleteHook(sql: SqlStorage, webhookId: number): boolean {
  const n = sql.exec(
    "DELETE FROM webhooks WHERE webhook_id = ?",
    webhookId,
  ).rowsWritten;
  sql.exec("DELETE FROM webhook_deliveries WHERE webhook_id = ?", webhookId);
  return n > 0;
}

/**
 * The hook as the audit log has it: where it sends what happens here, by host, since a hook's path may
 * be its receiver's secret. `version` climbs with every edit, so a new path or secret shows as one.
 */
const audited = (h: Webhooks.Val | undefined): Audit.State | null =>
  h === undefined
    ? null
    : {
        webhookId: h.webhookId,
        host: new URL(h.config.url).host,
        events: h.events,
        active: h.active,
        insecureSsl: h.config.insecureSsl,
        hasSecret: h.config.hasSecret,
        version: h.version,
      };

type DeliveryRow = {
  readonly repoId: number | null;
  readonly deliveryId: number;
  readonly webhookId: number;
  readonly guid: string;
  readonly event: string;
  readonly action: string | null;
  readonly eventSeq: number | null;
  readonly redelivery: number;
  readonly statusCode: number;
  readonly status: string;
  readonly durationMs: number;
  readonly deliveredAt: number;
  readonly attempt: number;
};

const SUMMARY_COLUMNS =
  "repo_id AS repoId, delivery_id AS deliveryId, webhook_id AS webhookId, guid, event, action, event_seq AS eventSeq, " +
  "redelivery, status_code AS statusCode, status, duration_ms AS durationMs, delivered_at AS deliveredAt, attempt";

function fromDeliveryRow(r: DeliveryRow): Webhooks.DeliverySummary {
  return {
    repoId: r.repoId,
    deliveryId: r.deliveryId,
    webhookId: r.webhookId,
    guid: r.guid,
    event: r.event,
    action: r.action,
    eventSeq: r.eventSeq,
    redelivery: r.redelivery !== 0,
    statusCode: r.statusCode,
    status: r.status,
    durationMs: r.durationMs,
    deliveredAt: r.deliveredAt,
    attempt: r.attempt,
  };
}

/**
 * A hook's deliveries newest first, before delivery `before` (null: the newest), within the window: all,
 * or those of one `kind`. Each kind is in order on the hook's index, so all of them is the two merged, read
 * no further than the page.
 */
function listDeliveries(
  sql: SqlStorage,
  webhookId: number,
  kind: Webhooks.DeliveryKind | undefined,
  before: number | null,
  limit: number,
  now: Repo.Millis,
): Webhooks.DeliverySummary[] {
  const of = (failed: 0 | 1) =>
    "SELECT " +
    SUMMARY_COLUMNS +
    " FROM webhook_deliveries WHERE webhook_id = ?1 AND failed = " +
    String(failed) +
    " AND delivery_id < ?2 AND delivered_at >= ?3";
  return sql
    .exec<DeliveryRow>(
      (kind === undefined
        ? of(0) + " UNION ALL " + of(1)
        : of(kind === "failure" ? 1 : 0)) +
        " ORDER BY deliveryId DESC LIMIT ?4",
      webhookId,
      before ?? Number.MAX_SAFE_INTEGER,
      now - DELIVERY_KEEP_MS,
      limit,
    )
    .toArray()
    .map(fromDeliveryRow);
}

function half(text: string): Webhooks.DeliveryHalf {
  const v: unknown = JSON.parse(text);
  if (typeof v !== "object" || v === null)
    return { headers: {}, payload: null, cut: null };
  const headers: unknown = Reflect.get(v, "headers");
  const payload: unknown = Reflect.get(v, "payload");
  const cut: unknown = Reflect.get(v, "cut");
  const h: Record<string, string> = {};
  if (typeof headers === "object" && headers !== null)
    for (const [k, x] of Object.entries(headers))
      if (typeof x === "string") h[k] = x;
  return {
    headers: h,
    payload: typeof payload === "string" ? payload : null,
    cut: typeof cut === "number" ? cut : null,
  };
}

/** One delivery with its request and response (`redeliverable` is the ops' to decide), within the window. */
function selectDelivery(
  sql: SqlStorage,
  webhookId: number,
  deliveryId: number,
  now: Repo.Millis,
): Omit<Webhooks.DeliveryVal, "redeliverable"> | undefined {
  const r = sql
    .exec<DeliveryRow & { request: string; response: string }>(
      "SELECT " +
        SUMMARY_COLUMNS +
        ", request, response FROM webhook_deliveries WHERE webhook_id = ? AND delivery_id = ? AND delivered_at >= ?",
      webhookId,
      deliveryId,
      now - DELIVERY_KEEP_MS,
    )
    .toArray()[0];
  return r === undefined
    ? undefined
    : {
        ...fromDeliveryRow(r),
        request: half(r.request),
        response: half(r.response),
      };
}

/** A body as stored: at most MAX_STORED_BODY characters, and its length when it was longer. */
function cutBody(
  headers: Readonly<Record<string, string>>,
  body: string | null,
): Webhooks.DeliveryHalf {
  if (body === null || body.length <= MAX_STORED_BODY)
    return { headers, payload: body, cut: null };
  return {
    headers,
    payload: body.slice(0, MAX_STORED_BODY),
    cut: body.length,
  };
}

/**
 * Record one attempt, set the hook's last response, and prune its log, the good and the failed each by
 * itself: what's past KEEP_DELIVERIES goes, and what's past DELIVERY_KEEP_MS among the TRIM_AGED oldest,
 * read from the start of that kind on the hook's index. Its id.
 */
function insertDelivery(
  sql: SqlStorage,
  r: Webhooks.DeliveryResult,
  now: Repo.Millis,
): number {
  const m = r.message;
  const { id, failed } = sql
    .exec<{ id: number; failed: number }>(
      "INSERT INTO webhook_deliveries (webhook_id, repo_id, guid, event, action, event_seq, redelivery, status_code, status, " +
        "duration_ms, delivered_at, attempt, request, response) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "RETURNING delivery_id AS id, failed",
      m.webhookId,
      m.tenantId === undefined ? null : m.repoId,
      m.guid,
      m.event,
      m.action,
      m.eventSeq,
      m.redeliver === null ? 0 : 1,
      r.statusCode,
      r.status,
      r.durationMs,
      now,
      r.attempt,
      JSON.stringify(cutBody(r.request.headers, r.request.payload)),
      JSON.stringify(cutBody(r.response.headers, r.response.payload)),
    )
    .one();
  // `logged` and `logged_failed` stay true because this is the one write that changes a log and keeps its hook (a hook's
  // delete takes its log with it): a write that clears a hook's log sets them too.
  // Ids rise with time, so a kind's oldest are first on the hook's index, both those past
  // KEEP_DELIVERIES (the `over` oldest) and those past DELIVERY_KEEP_MS.
  const log = sql
    .exec<{ logged: number; loggedFailed: number }>(
      "SELECT logged, logged_failed AS loggedFailed FROM webhooks WHERE webhook_id = ?",
      m.webhookId,
    )
    .toArray()[0] ?? { logged: 0, loggedFailed: 0 };
  /** Prune those of one kind, now `count` of them: how many are left. */
  const pruned = (kind: 0 | 1, count: number): number => {
    const over = Math.max(count - KEEP_DELIVERIES, 0);
    const gone = sql
      .exec(
        "DELETE FROM webhook_deliveries WHERE delivery_id IN (" +
          "SELECT delivery_id FROM webhook_deliveries WHERE webhook_id = ?1 AND failed = ?2 ORDER BY delivery_id LIMIT ?3) " +
          "AND (delivered_at < ?4 OR delivery_id IN (" +
          "SELECT delivery_id FROM webhook_deliveries WHERE webhook_id = ?1 AND failed = ?2 ORDER BY delivery_id LIMIT ?5)) " +
          "RETURNING delivery_id",
        m.webhookId,
        kind,
        over + TRIM_AGED,
        now - DELIVERY_KEEP_MS,
        over,
      )
      .toArray().length;
    return count - gone;
  };
  const ok = failed === 0;
  const failedLeft = pruned(1, log.loggedFailed + failed);
  const goodLeft = pruned(0, log.logged - log.loggedFailed + 1 - failed);
  sql.exec(
    "UPDATE webhooks SET logged = ?, logged_failed = ?, last_failed_at = CASE WHEN ? THEN last_failed_at ELSE ? END, last_code = ?, last_status = ?, last_message = ?, " +
      "failures = CASE WHEN ? THEN 0 ELSE failures + 1 END, " +
      "failing_since = CASE WHEN ? THEN NULL ELSE COALESCE(failing_since, ?) END WHERE webhook_id = ?",
    goodLeft + failedLeft,
    failedLeft,
    failed === 0 ? 1 : 0,
    now,
    r.statusCode === 0 ? null : r.statusCode,
    ok ? "active" : "failed",
    r.status,
    ok ? 1 : 0,
    ok ? 1 : 0,
    now,
    m.webhookId,
  );
  // Failing for long enough, and often enough, it's turned off, saying why where its admin reads it.
  sql.exec(
    "UPDATE webhooks SET active = 0, last_message = ? WHERE webhook_id = ? AND active = 1 " +
      "AND failures >= ? AND failing_since <= ?",
    OFF_MESSAGE,
    m.webhookId,
    OFF_AFTER_FAILURES,
    now - FAILING_FOR_MS,
  );
  return id;
}

/** What a hook turned off by its failures says, in its last_response. */
const OFF_MESSAGE =
  "Turned off: its last " +
  String(OFF_AFTER_FAILURES) +
  " delivery attempts failed, for more than a day. Fix the receiver, then set it active again.";

/**
 * Count a ping or a redelivery against the hook's hour: false when it has had ASKS_PER_HOUR in the
 * hour since its first, and then counts nothing.
 */
function takeAsk(
  sql: SqlStorage,
  webhookId: number,
  now: Repo.Millis,
): boolean {
  const hourAgo = now - 3_600_000;
  return (
    sql.exec(
      "UPDATE webhooks SET asks = CASE WHEN asks_from <= ? THEN 1 ELSE asks + 1 END, " +
        "asks_from = CASE WHEN asks_from <= ? THEN ? ELSE asks_from END " +
        "WHERE webhook_id = ? AND (asks_from <= ? OR asks < ?)",
      hourAgo,
      hourAgo,
      now,
      webhookId,
      hourAgo,
      ASKS_PER_HOUR,
    ).rowsWritten > 0
  );
}

/** Every hook and its log: the repository changed hands, and they were set by the last owner's people. */
function deleteAll(sql: SqlStorage): void {
  sql.exec("DELETE FROM webhook_deliveries");
  sql.exec("DELETE FROM webhooks");
}

export type { StoredHook, HookFields, WebhookRow as Row };
export {
  webhooksMigrations as migrations,
  audited,
  listHooks as list,
  selectHook as select,
  countHooks as count,
  insertHook as insert,
  updateHook as update,
  deleteHook as remove,
  deleteAll,
  listDeliveries,
  selectDelivery,
  insertDelivery,
  takeAsk,
  OFF_MESSAGE,
};
