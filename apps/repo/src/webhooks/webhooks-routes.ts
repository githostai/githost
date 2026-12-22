// The webhooks aspect's routes within the repository's object `r<repoId>`, and the
// githost-hook-deliveries consumer that calls two of them. Every hook route is hooks:admin, and
// Not Found to anyone else (as GitHub answers). prepare and record accept only repo's own
// hook-deliveries claim.
import {
  FRONTS,
  principal,
  service,
  type Consumer,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const admin = [principal, COLLAB];

/** Good deliveries kept per hook, and as many failed: older ones are pruned as new ones are recorded. */
const KEEP_DELIVERIES = 500;

/** The service claim repo's delivery consumer calls prepare and record under. */
const HOOK_DELIVERIES = { iss: ["repo"], purpose: "hook-deliveries" } as const;

const consumerOnly = [service(HOOK_DELIVERIES.iss, HOOK_DELIVERIES.purpose)];

const WEBHOOKS_ROUTES: readonly Route[] = [
  {
    aspect: "webhooks",
    method: "GET",
    path: "/webhooks",
    accepts: admin,
    subrequests: 1,
    summary:
      "The repository's webhooks, oldest first (hooks:admin, else 404): at most MAX_HOOKS Webhooks.Val.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks",
    accepts: admin,
    subrequests: 2,
    summary:
      "Create a webhook (hooks:admin, else 404): Webhooks.Write with its url. 201 with Webhooks.Val; 422 past MAX_HOOKS, for a URL that isn't public http(s), a secret past MAX_SECRET or events past MAX_EVENTS. An active hook is pinged: one send.",
    // Measured at 56 read and 19 written beside 18 hooks: the hooks are counted, at most MAX_HOOKS.
    rows: { read: 75, written: 24 },
  },
  {
    aspect: "webhooks",
    method: "GET",
    path: "/webhooks/:webhook_id(\\d+)",
    accepts: admin,
    subrequests: 1,
    summary: "One webhook (hooks:admin, else 404). 404 when there's none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "webhooks",
    method: "PATCH",
    path: "/webhooks/:webhook_id(\\d+)",
    accepts: admin,
    subrequests: 1,
    summary:
      "Change a webhook (hooks:admin, else 404): Webhooks.Write, absent fields kept, checked as on create. 200 with Webhooks.Val.",
    // Measured at 35 read and 13 written.
    rows: { read: 44, written: 17 },
  },
  {
    aspect: "webhooks",
    method: "DELETE",
    path: "/webhooks/:webhook_id(\\d+)",
    accepts: admin,
    subrequests: 1,
    summary:
      "Delete a webhook and its deliveries (hooks:admin, else 404). 204.",
    // Its log goes with it, a row read and written each, at most KEEP_DELIVERIES of each kind: measured at
    // 1,033 read and 1,013 written with a full log.
    rows: { read: 2 * KEEP_DELIVERIES + 60, written: 2 * KEEP_DELIVERIES + 30 },
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/pings",
    accepts: admin,
    subrequests: 2,
    summary: "Ping a webhook (hooks:admin, else 404): one send. 204.",
    // Measured at 3 read and 1 written.
    rows: { read: 6, written: 2 },
  },
  {
    aspect: "webhooks",
    method: "GET",
    path: "/webhooks/:webhook_id(\\d+)/deliveries",
    accepts: admin,
    subrequests: 1,
    summary:
      "A page of the hook's deliveries, newest first (hooks:admin, else 404): ?limit (at most MAX_DELIVERY_PAGE), ?cursor (a delivery id) and ?status (success or failure). Repo.Page of Webhooks.DeliverySummary.",
    // Measured at 103 read for a page of 100 from a full log.
    rows: { read: 120, written: 0 },
  },
  {
    aspect: "webhooks",
    method: "GET",
    path: "/webhooks/:webhook_id(\\d+)/deliveries/:delivery_id(\\d+)",
    accepts: admin,
    subrequests: 1,
    summary:
      "One delivery with its request and response (hooks:admin, else 404): Webhooks.DeliveryVal.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/deliveries/:delivery_id(\\d+)/attempts",
    accepts: admin,
    subrequests: 2,
    summary:
      "Send a delivery again, under its guid (hooks:admin, else 404): one send. 202; 422 when its body was cut and its event has gone.",
    // Measured at 4 read and 1 written.
    rows: { read: 6, written: 2 },
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/prepare",
    accepts: consumerOnly,
    subrequests: 3,
    summary:
      "For the delivery consumer: Webhooks.DeliveryMessage in, the signed request out (WebhooksOps.Prepared), or 204 when there's nothing to send. A deleted repository tells only of its deletion. One directory read for the names the body carries; a push reads its commits from the engine in 1 or 2 more, and a workflow_run, check_suite or status its commit in 1, or 2 when a fork's pull is at it.",
    // Measured at 4 read for a push: the hook and the event, whose payload carries what the body says.
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks/body",
    accepts: consumerOnly,
    subrequests: 3,
    summary:
      "For the delivery consumer: {tenantId, eventSeq, event, action} in, {body} out, an event's body for a hook of the organization, which signs it (tenant-routes.ts); 204 when there's none to give: the organization hasn't owned the repository since the event, or the event has gone. A deleted repository tells only of its deletion. Reads as prepare's.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/deliveries",
    accepts: consumerOnly,
    subrequests: 0,
    summary:
      "For the delivery consumer: record what a delivery saw (Webhooks.DeliveryResult). 201 with its id, or 204 when the hook has gone.",
    // Measured at 66 read and 5 written with a full log: the hook's oldest past KEEP_DELIVERIES go, and
    // what's past its 30 days among the next few, of the good and of the failed (webhooks-sql.ts TRIM_AGED).
    rows: { read: 80, written: 7 },
  },
];

/** Per delivery: an organization's has the repository's body first; then prepare, the POST to the hook's URL, record. */
const DELIVERY_SUBREQUESTS = 4;
/** Deliveries per invocation: main's HOOK_DELIVERY_BATCH. */
const DELIVERY_BATCH = 4;

const WEBHOOKS_CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-hook-deliveries",
    maxBatchSize: DELIVERY_BATCH,
    subrequestsPerMessage: DELIVERY_SUBREQUESTS,
    summary:
      "Webhook deliveries: per message, the keeper's prepare (RepoDomain, or an organization's TenantDomain, which RepoDomain first gives the event's body), the POST to the hook's URL (re-checked first), and the keeper's record.",
  },
];

export {
  DELIVERY_BATCH,
  DELIVERY_SUBREQUESTS,
  HOOK_DELIVERIES,
  KEEP_DELIVERIES,
  WEBHOOKS_CONSUMERS,
  WEBHOOKS_ROUTES,
};
