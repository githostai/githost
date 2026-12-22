// The webhooks aspect's typed client (backend-client): one function per front-facing route in
// webhooks-routes.ts, each one call on the caller's seal to whoever keeps the hooks: a repository's object
// (ofRepo), whose routes are hooks:admin and anyone else's 404, or an organization's (ofOrg), its owners'.
import { pathSegment as seg, queryString as query } from "../client-url.ts";
import type { DomainResponse } from "@githost/lib/domain-fetch";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Tenant from "../tenant/tenant.ts";
import { callTenant } from "../tenant/tenant-client.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Webhooks from "./webhooks.ts";

/** Whose hooks: one call to the object that keeps them. */
type Keeper = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
) => Promise<DomainResponse>;

/** Repository `repoId`'s own hooks. */
const ofRepo =
  (access: CollabAccess, repoId: number): Keeper =>
  (method, path, body) =>
    callRepo(access, repoId, method, path, body);

/** The organization `ref`'s, which hear every repository it owns. */
const ofOrg =
  (access: Tenant.DomainAccess, ref: Tenant.Ref): Keeper =>
  (method, path, body) =>
    callTenant(access, ref, method, path, body);

const hookPath = (webhookId: number): string => "/webhooks/" + seg(webhookId);

const deliveryPath = (webhookId: number, deliveryId: number): string =>
  hookPath(webhookId) + "/deliveries/" + seg(deliveryId);

/** `GET /webhooks`: every hook, oldest first. */
async function listHooks(of: Keeper): Promise<Webhooks.Val[]> {
  return (await of("GET", "/webhooks")).json<Webhooks.Val[]>();
}

/** `POST /webhooks`: a new hook, pinged when active. */
async function createHook(
  of: Keeper,
  write: Webhooks.Write,
): Promise<Webhooks.Val> {
  return (await of("POST", "/webhooks", write)).json<Webhooks.Val>();
}

/** `GET /webhooks/:id`. */
async function getHook(of: Keeper, webhookId: number): Promise<Webhooks.Val> {
  return (await of("GET", hookPath(webhookId))).json<Webhooks.Val>();
}

/** `PATCH /webhooks/:id`: absent fields kept. */
async function updateHook(
  of: Keeper,
  webhookId: number,
  write: Webhooks.Write,
): Promise<Webhooks.Val> {
  return (await of("PATCH", hookPath(webhookId), write)).json<Webhooks.Val>();
}

/** `DELETE /webhooks/:id`: the hook and its deliveries. */
async function deleteHook(of: Keeper, webhookId: number): Promise<void> {
  await of("DELETE", hookPath(webhookId));
}

/** `POST /webhooks/:id/pings`. */
async function pingHook(of: Keeper, webhookId: number): Promise<void> {
  await of("POST", hookPath(webhookId) + "/pings");
}

/** `GET /webhooks/:id/deliveries`: a page, newest first, after `cursor` (a page's `next`): all, or one `status`. */
async function listDeliveries(
  of: Keeper,
  webhookId: number,
  page: {
    readonly limit: number;
    readonly cursor: string | null;
    readonly status: Webhooks.DeliveryKind | undefined;
  },
): Promise<Repo.Page<Webhooks.DeliverySummary>> {
  return (
    await of(
      "GET",
      hookPath(webhookId) +
        "/deliveries" +
        query({
          limit: page.limit,
          cursor: page.cursor,
          status: page.status ?? null,
        }),
    )
  ).json<Repo.Page<Webhooks.DeliverySummary>>();
}

/** `GET /webhooks/:id/deliveries/:delivery_id`: with its request and response. */
async function getDelivery(
  of: Keeper,
  webhookId: number,
  deliveryId: number,
): Promise<Webhooks.DeliveryVal> {
  return (
    await of("GET", deliveryPath(webhookId, deliveryId))
  ).json<Webhooks.DeliveryVal>();
}

/** `POST /webhooks/:id/deliveries/:delivery_id/attempts`: send it again. */
async function redeliver(
  of: Keeper,
  webhookId: number,
  deliveryId: number,
): Promise<void> {
  await of("POST", deliveryPath(webhookId, deliveryId) + "/attempts");
}

export type { Keeper };
export {
  ofRepo,
  ofOrg,
  listHooks,
  createHook,
  getHook,
  updateHook,
  deleteHook,
  pingHook,
  listDeliveries,
  getDelivery,
  redeliver,
};
