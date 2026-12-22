// Webhooks, a repository's (GitHub's /repos/:owner/:repo/hooks) and an organization's (/orgs/:org/hooks), by
// the same functions: `Whose` says which, `ofRepo` or `ofOrg`. The Repo or the Tenant that keeps them decides
// who may (hooks:admin, Not Found to anyone else; the organization's owners) and checks every field a hook stores: its URL
// (public http(s) only), its secret, its events, at most 20 hooks. rest reads GitHub's body (a
// hook's `name` must be "web"; `config.url` is required to create one; a secret may come as a
// number or a boolean, as GitHub takes it) into Repo's Write, and shapes Repo's answers.
//
// Each function: the directory's row (1), then one call to the hooks' keeper (1).

import { accountByLogin, repoByName } from "@githost/directory/read";
import {
  deliveryShape,
  hookShape,
  orgHooks,
  repoHooks,
  type HooksAt,
} from "@githost/github-shapes/webhooks";
import * as Client from "@githost/repo/webhooks-client";
import type * as Webhooks from "@githost/repo/webhooks";
import { flag, invalid, record, texts, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { notFound } from "./names.ts";
import {
  cursorOf,
  idKeyOf,
  limitOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: the directory's row and one call to the hooks' keeper. */
export const BOUNDS = {
  listHooks: 2,
  createHook: 2,
  getHook: 2,
  updateHook: 2,
  deleteHook: 2,
  getHookConfig: 2,
  updateHookConfig: 2,
  pingHook: 2,
  listDeliveries: 2,
  getDelivery: 2,
  redeliver: 2,
} as const;

export type { Body } from "./body.ts";

/** Whose hooks a request is about: found by name (1), it says how they're shaped and whom to ask. */
export type Whose = (
  deps: Deps,
) => Promise<{ readonly at: HooksAt; readonly keeper: Client.Keeper }>;

/** Repository `owner/name`'s own. */
export const ofRepo =
  (owner: string, name: string): Whose =>
  async (deps) => {
    const d = await repoByName(deps.directory, owner, name);
    if (d === undefined) throw notFound();
    return {
      at: repoHooks({
        origin: deps.origin,
        repo: { id: d.id, owner: d.owner, name: d.name },
      }),
      keeper: Client.ofRepo(deps.collab, d.id),
    };
  };

/** The organization `org`'s, which hear every repository it owns. */
export const ofOrg =
  (org: string): Whose =>
  async (deps) => {
    const a = await accountByLogin(deps.directory, org);
    if (a?.type !== "Organization") throw notFound();
    return {
      at: orgHooks(deps.origin, a.login),
      keeper: Client.ofOrg(deps.tenant, { tenantId: a.id }),
    };
  };

/**
 * A body read for a write, after the caller is known to be allowed it, as GitHub answers: 401 signed out,
 * 404 to a reader without hooks:admin, and only then 422 for what's wrong in the body. A body that reads
 * goes on to the write, whose own call decides; one that doesn't asks the keeper for the hooks and
 * answers with its refusal if it has one, so still one call to it.
 */
async function bodyOf<T>(keeper: Client.Keeper, read: () => T): Promise<T> {
  try {
    return read();
  } catch (e) {
    await Client.listHooks(keeper);
    throw e;
  }
}

/** A path's hook or delivery id: a positive integer, else Not Found. */
export function idOf(raw: string): number {
  const n = Number(raw);
  if (!/^\d{1,15}$/.test(raw) || !Number.isSafeInteger(n) || n <= 0)
    throw notFound();
  return n;
}

/** `insecure_ssl`: "0" or "1", or a number; anything else reads as "0", as main read it. */
function insecureOf(c: Body): boolean | undefined {
  const v = c["insecure_ssl"];
  if (v === undefined || v === null) return undefined;
  return (typeof v === "string" || typeof v === "number") && String(v) === "1";
}

/** `secret`: a string, number or boolean, as GitHub takes it; null or "" removes it. */
function secretOf(c: Body): string | null | undefined {
  const v = c["secret"];
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    return String(v);
  throw invalid("config.secret must be a string");
}

/** A hook's `config` as Repo's Write: what's absent is kept. */
function configOf(c: Body): Webhooks.Write {
  const url = c["url"];
  if (url !== undefined && typeof url !== "string")
    throw invalid("config.url must be a string");
  const ct = c["content_type"];
  if (ct !== undefined && ct !== null && ct !== "json" && ct !== "form")
    throw invalid("config.content_type must be json or form");
  return {
    url,
    contentType: ct === "json" || ct === "form" ? ct : undefined,
    insecureSsl: insecureOf(c),
    secret: secretOf(c),
  };
}

/** A hook's body (POST and PATCH): `name`, `active`, `events`, `add_events`, `remove_events`, `config`. */
function writeOf(b: Body, creating: boolean): Webhooks.Write {
  const n = b["name"];
  if (n !== undefined && n !== null && n !== "web")
    throw invalid("name must be web");
  const config = record(b, "config");
  if (creating && config === undefined) throw invalid("config is required");
  if (creating && config !== undefined && typeof config["url"] !== "string")
    throw invalid("config.url is required");
  return {
    ...(config === undefined ? {} : configOf(config)),
    active: flag(b, "active"),
    events: texts(b, "events"),
    addEvents: texts(b, "add_events"),
    removeEvents: texts(b, "remove_events"),
  };
}

/** `GET …/hooks`. */
export async function listHooks(deps: Deps, whose: Whose) {
  const { at, keeper } = await whose(deps);
  const hooks = await Client.listHooks(keeper);
  return hooks.map((h) => hookShape(at, h));
}

/** `POST …/hooks {name?, config, events?, active?}`: 201; an active hook is pinged. */
export async function createHook(deps: Deps, whose: Whose, b: Body) {
  const { at, keeper } = await whose(deps);
  const write = await bodyOf(keeper, () => writeOf(b, true));
  return hookShape(at, await Client.createHook(keeper, write));
}

/** `GET …/hooks/:hook_id`. */
export async function getHook(deps: Deps, whose: Whose, hookId: number) {
  const { at, keeper } = await whose(deps);
  return hookShape(at, await Client.getHook(keeper, hookId));
}

/** `PATCH …/hooks/:hook_id {config?, events?, add_events?, remove_events?, active?}`. */
export async function updateHook(
  deps: Deps,
  whose: Whose,
  hookId: number,
  b: Body,
) {
  const { at, keeper } = await whose(deps);
  const write = await bodyOf(keeper, () => writeOf(b, false));
  return hookShape(at, await Client.updateHook(keeper, hookId, write));
}

/** `DELETE …/hooks/:hook_id`. */
export async function deleteHook(
  deps: Deps,
  whose: Whose,
  hookId: number,
): Promise<void> {
  const { keeper } = await whose(deps);
  await Client.deleteHook(keeper, hookId);
}

/** `GET …/hooks/:hook_id/config`: the secret masked. */
export async function getHookConfig(deps: Deps, whose: Whose, hookId: number) {
  return (await getHook(deps, whose, hookId)).config;
}

/** `PATCH …/hooks/:hook_id/config {url?, content_type?, secret?, insecure_ssl?}`. */
export async function updateHookConfig(
  deps: Deps,
  whose: Whose,
  hookId: number,
  b: Body,
) {
  const { at, keeper } = await whose(deps);
  const write = await bodyOf(keeper, () => configOf(b));
  return hookShape(at, await Client.updateHook(keeper, hookId, write)).config;
}

/** `POST …/hooks/:hook_id/pings`: 204. */
export async function pingHook(
  deps: Deps,
  whose: Whose,
  hookId: number,
): Promise<void> {
  const { keeper } = await whose(deps);
  await Client.pingHook(keeper, hookId);
}

/** `GET …/hooks/:hook_id/deliveries`: newest first, keyset-paged by id; `status` one kind (GitHub's `success` or `failure`). */
export async function listDeliveries(
  deps: Deps,
  whose: Whose,
  hookId: number,
  q: PageQuery & { readonly status?: string | undefined },
): Promise<Page<ReturnType<typeof deliveryShape>>> {
  const limit = limitOf(q);
  const after = idKeyOf(q);
  const status = kindOf(q.status);
  const { at, keeper } = await whose(deps);
  const page = await Client.listDeliveries(keeper, hookId, {
    limit,
    cursor: after === 0 ? null : String(after),
    status,
  });
  return {
    items: page.items.map((x) => deliveryShape(at, deliveryFacts(x), false)),
    next: page.next === null ? null : cursorOf("id", page.next),
  };
}

/** GitHub's `status` filter; any other word is refused, as GitHub does. */
function kindOf(status: string | undefined): Webhooks.DeliveryKind | undefined {
  if (status === undefined || status === "success" || status === "failure")
    return status;
  throw invalid("status must be success or failure");
}

/** A summary as the shape reads it: no request or response in a list. */
const deliveryFacts = (x: Webhooks.DeliverySummary) => ({
  ...x,
  request: { headers: {}, payload: null, cut: null },
  response: { headers: {}, payload: null, cut: null },
});

/** `GET …/hooks/:hook_id/deliveries/:delivery_id`: with its request and response. */
export async function getDelivery(
  deps: Deps,
  whose: Whose,
  hookId: number,
  deliveryId: number,
) {
  const { at, keeper } = await whose(deps);
  return deliveryShape(
    at,
    await Client.getDelivery(keeper, hookId, deliveryId),
    true,
  );
}

/**
 * `POST …/hooks/:hook_id/deliveries/:delivery_id/attempts`: 202. 422 when its
 * body was cut and its event has gone.
 */
export async function redeliver(
  deps: Deps,
  whose: Whose,
  hookId: number,
  deliveryId: number,
): Promise<void> {
  const { keeper } = await whose(deps);
  await Client.redeliver(keeper, hookId, deliveryId);
}
