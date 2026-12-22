// What keeping webhooks takes, whichever object keeps them: a repository's own (webhooks-ops.ts) or an
// organization's, for all its repositories (tenant/org-hooks, githost#604). Both have the same tables
// (webhooks-sql.ts), limits, checks and log, and send through the same queue. A Keeper is what differs:
// whose they are, what its secrets are sealed to, and how it audits a change.
import {
  deliveryGuid,
  deliveryRequest,
  type DeliveryTarget,
  type HookFacts,
} from "@githost/github-shapes/webhooks";
import { HttpError } from "@githost/lib/http-error";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import * as Webhooks from "./webhooks.ts";
import {
  EVENT_NAME,
  MAX_EVENTS,
  MAX_HOOKS,
  MAX_SECRET,
  MAX_URL,
} from "./webhooks.ts";
import { openSecret, sealSecret } from "./webhooks-seal.ts";
import * as WebhooksSql from "./webhooks-sql.ts";
import { targetRefusal } from "./webhooks-target.ts";

type Change = "created" | "edited" | "deleted";

interface Keeper {
  readonly storage: DurableObjectStorage;
  /** DATA_KEYS, which seal its hooks' secrets. */
  readonly keys: string;
  readonly target: DeliveryTarget["target"];
  /** Run `change` in one transaction, as the caller, in the audit log's terms. */
  write<T>(now: number, change: () => T): T;
  /** Within `write`: hook `webhookId` changed, from `before`. */
  changed(
    what: Change,
    webhookId: number,
    before: Webhooks.Val | undefined,
    now: number,
  ): void;
  /** Whether the event `d` tells of can still be told, so a body too long to keep can be built again. */
  rebuilds(d: Kept): boolean;
  /** Queue one delivery: 1 send. */
  send(d: Asked): Promise<void>;
}

/** A delivery as its log keeps it. */
type Kept = Omit<Webhooks.DeliveryVal, "redeliverable">;

/** A delivery somebody asked for: a ping, or one sent again. */
interface Asked {
  readonly webhookId: number;
  readonly event: string;
  readonly action: string | null;
  readonly eventSeq: number | null;
  readonly guid: string;
  /** The delivery sent again; null: a ping. */
  readonly again: Kept | null;
}

/** What prepare answers: the request to send, or a refusal to record without sending. */
type Prepared =
  | ({ readonly kind: "send" } & Webhooks.PreparedDelivery)
  | {
      readonly kind: "refused";
      readonly status: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly payload: string;
    };

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** What a secret is bound to, so one object's sealed text opens on no other. */
const boundTo = (t: Keeper["target"]): number | string =>
  t.type === "repository" ? t.id : "t" + String(t.id);

/** A list of event names: each matching EVENT_NAME, duplicates dropped. */
function eventNames(list: readonly string[], field: string): string[] {
  if (!list.every((e) => EVENT_NAME.test(e)))
    invalid(field + ": each event is 1 to 64 of a-z, _ and *");
  return [...new Set(list)];
}

/** What `write` sets `prev` to (a new hook when undefined), checked; the secret sealed. */
async function resolve(
  k: Keeper,
  prev: WebhooksSql.StoredHook | undefined,
  write: Webhooks.Write,
): Promise<WebhooksSql.HookFields> {
  const url = write.url ?? prev?.val.config.url;
  if (url === undefined) return invalid("config.url is required");
  if (url.length > MAX_URL)
    invalid("config.url is longer than " + String(MAX_URL) + " characters");
  const refused = targetRefusal(url);
  if (refused !== null) invalid("config.url " + refused);
  let events =
    write.events === undefined
      ? [...(prev?.val.events ?? ["push"])]
      : eventNames(write.events, "events");
  if (write.addEvents !== undefined)
    events = [
      ...new Set([...events, ...eventNames(write.addEvents, "add_events")]),
    ];
  if (write.removeEvents !== undefined) {
    const gone = new Set(eventNames(write.removeEvents, "remove_events"));
    events = events.filter((e) => !gone.has(e));
  }
  if (events.length > MAX_EVENTS)
    invalid("at most " + String(MAX_EVENTS) + " events");
  let sealedSecret = prev?.sealedSecret ?? null;
  if (write.secret !== undefined) {
    if (write.secret === null || write.secret === "") sealedSecret = null;
    else if (write.secret.length > MAX_SECRET)
      invalid(
        "config.secret is longer than " + String(MAX_SECRET) + " characters",
      );
    else
      sealedSecret = await sealSecret(k.keys, boundTo(k.target), write.secret);
  }
  return {
    active: write.active ?? prev?.val.active ?? true,
    events,
    url,
    contentType: write.contentType ?? prev?.val.config.contentType ?? "json",
    insecureSsl: write.insecureSsl ?? prev?.val.config.insecureSsl ?? false,
    sealedSecret,
  };
}

/** Hook `webhookId`, or 404. */
const stored = (k: Keeper, webhookId: number): Webhooks.Val =>
  WebhooksSql.select(k.storage.sql, webhookId)?.val ?? notFound();

/** A new hook (at most MAX_HOOKS), pinged when active, as GitHub does. 1 send. */
async function create(
  k: Keeper,
  write: Webhooks.Write,
  now: number,
): Promise<Webhooks.Val> {
  const fields = await resolve(k, undefined, write);
  const { sql } = k.storage;
  const hook = k.write(now, () => {
    if (WebhooksSql.count(sql) >= MAX_HOOKS)
      invalid(
        (k.target.type === "repository" ? "a repository" : "an organization") +
          " has at most " +
          String(MAX_HOOKS) +
          " webhooks",
      );
    const id = WebhooksSql.insert(sql, fields, now);
    k.changed("created", id, undefined, now);
    return stored(k, id);
  });
  if (hook.active) await ping(k, hook.webhookId);
  return hook;
}

/** Change a hook. The transaction re-reads the hook its checks read. */
async function update(
  k: Keeper,
  webhookId: number,
  write: Webhooks.Write,
  now: number,
): Promise<Webhooks.Val> {
  const { sql } = k.storage;
  const before = WebhooksSql.select(sql, webhookId) ?? notFound();
  const fields = await resolve(k, before, write);
  return k.write(now, () => {
    // Deleted or changed meanwhile: a 404, or a 409 to read it again.
    const current = stored(k, webhookId);
    if (current.version !== before.val.version)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: "the webhook changed while this write was checked",
      });
    WebhooksSql.update(sql, webhookId, fields, now);
    k.changed("edited", webhookId, current, now);
    return stored(k, webhookId);
  });
}

/** Delete a hook and its log. */
function remove(k: Keeper, webhookId: number, now: number): void {
  k.write(now, () => {
    const before = stored(k, webhookId);
    WebhooksSql.remove(k.storage.sql, webhookId);
    k.changed("deleted", webhookId, before, now);
  });
}

/** Count a ping or a redelivery an admin asked for; past the hour's ASKS_PER_HOUR, a 429. */
function ask(k: Keeper, webhookId: number): void {
  if (
    k.storage.transactionSync(() =>
      WebhooksSql.takeAsk(k.storage.sql, webhookId, Date.now()),
    )
  )
    return;
  throw new HttpError({
    status: 429,
    type: "rate-limited",
    message:
      "a webhook takes at most " +
      String(Webhooks.ASKS_PER_HOUR) +
      " pings and redeliveries an hour; this one has had them, so try again within the hour",
    retryAfter: 3600,
  });
}

/** Ping a hook, asked for or new: 1 send. Counted against the hook's hour. */
async function ping(k: Keeper, webhookId: number): Promise<void> {
  stored(k, webhookId);
  ask(k, webhookId);
  await k.send({
    webhookId,
    event: "ping",
    action: null,
    eventSeq: null,
    guid: crypto.randomUUID(),
    again: null,
  });
}

/** One delivery of a hook's, or 404, with whether it can be sent again: its body whole, or built again. */
function delivery(
  k: Keeper,
  webhookId: number,
  deliveryId: number,
  now: number,
): Webhooks.DeliveryVal {
  stored(k, webhookId);
  const d =
    WebhooksSql.selectDelivery(k.storage.sql, webhookId, deliveryId, now) ??
    notFound();
  return { ...d, redeliverable: d.request.cut === null || k.rebuilds(d) };
}

/** Send a delivery again, under its guid, to the address the hook has now: 1 send. 422 when it can't be. */
async function redeliver(
  k: Keeper,
  webhookId: number,
  deliveryId: number,
  now: number,
): Promise<void> {
  const d = delivery(k, webhookId, deliveryId, now);
  if (!d.redeliverable)
    invalid(
      "this delivery's payload was longer than the 65,536 characters stored, and its event is no longer kept",
    );
  ask(k, d.webhookId);
  await k.send({
    webhookId: d.webhookId,
    event: d.event,
    action: d.action,
    eventSeq: d.eventSeq,
    guid: d.guid,
    again: d,
  });
}

/** The request that carries `json` to `hook`, signed here so the secret never leaves the object. */
async function signed(
  k: Keeper,
  hook: WebhooksSql.StoredHook,
  m: { readonly event: string; readonly guid: string },
  json: string,
): Promise<Prepared> {
  let secret: string | undefined;
  if (hook.sealedSecret !== null) {
    const opened = await openSecret(
      k.keys,
      boundTo(k.target),
      hook.sealedSecret,
    );
    // Never sent unsigned: a secret no key opens is refused, and recorded as such.
    if (opened === null)
      return {
        kind: "refused",
        status: "refused: the hook's secret can't be read",
        headers: {},
        payload: json,
      };
    secret = opened;
  }
  const request = await deliveryRequest(
    {
      event: m.event,
      guid: m.guid,
      hookId: hook.val.webhookId,
      target: k.target,
      contentType: hook.val.config.contentType,
    },
    json,
    secret,
  );
  return {
    kind: "send",
    url: hook.val.config.url,
    headers: request.headers,
    body: request.body,
    payload: json,
  };
}

/** Record what the consumer saw: its id, or null when the hook is gone. */
const record = (
  k: Pick<Keeper, "storage">,
  r: Webhooks.DeliveryResult,
  now: number,
): number | null =>
  k.storage.transactionSync(() =>
    WebhooksSql.select(k.storage.sql, r.message.webhookId) === undefined
      ? null
      : WebhooksSql.insertDelivery(k.storage.sql, r, now),
  );

/** Whether a hook subscribed to `events` takes `event`. */
const subscribed = (events: readonly string[], event: string): boolean =>
  events.includes("*") || events.includes(event);

/** One of GitHub's events: `issues` `opened`. */
interface Told {
  readonly event: string;
  readonly action: string | null;
}

/** Whether an active hook here takes one of `events`: a read of at most MAX_HOOKS rows. */
const anyTakes = (sql: SqlStorage, events: readonly Told[]): boolean =>
  WebhooksSql.list(sql).some(
    (h) =>
      h.val.active && events.some((w) => subscribed(h.val.events, w.event)),
  );

/**
 * One delivery per (event, active hook that takes it). `source` names the event among everything this
 * keeper's hooks are told, so a delivery's guid is the same each time it's worked out, and no other's.
 */
async function deliveriesOf(
  sql: SqlStorage,
  events: readonly Told[],
  source: string,
  eventSeq: number,
): Promise<Webhooks.DeliveryPart[]> {
  const hooks = WebhooksSql.list(sql).filter((h) => h.val.active);
  const out: Webhooks.DeliveryPart[] = [];
  for (const w of events) {
    // Two actions of one event (a rename that also changes who can see it) are two deliveries.
    const first = events.find((x) => x.event === w.event) === w;
    const named =
      source + "/" + w.event + (first ? "" : "/" + String(w.action));
    for (const h of hooks)
      if (subscribed(h.val.events, w.event))
        out.push({
          webhookId: h.val.webhookId,
          event: w.event,
          action: w.action,
          eventSeq,
          guid: await deliveryGuid(named, h.val.webhookId),
          redeliver: null,
        });
  }
  return out;
}

function hookFacts(h: Webhooks.Val): HookFacts {
  return {
    webhookId: h.webhookId,
    name: h.name,
    active: h.active,
    events: h.events,
    config: h.config,
    lastResponse: h.lastResponse,
    createdAt: h.createdAt,
    updatedAt: h.updatedAt,
  };
}

export type { Asked, Change, Keeper, Kept, Prepared, Told };
export {
  anyTakes,
  create,
  deliveriesOf,
  delivery,
  hookFacts,
  ping,
  record,
  redeliver,
  remove,
  signed,
  stored,
  update,
};
