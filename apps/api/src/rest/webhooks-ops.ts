// REST v3's webhooks, a repository's (GitHub's /repos/:owner/:repo/hooks) and an organization's
// (/orgs/:org/hooks, githost#604), by the same handlers: each one @githost/rest function on the caller's
// seal, for the hooks `whose` says. The object that keeps them decides who may: a repository's answers Not
// Found to anyone but hooks:admin, a signed-out caller too, as GitHub and main do, and an organization's
// refuses anyone but its owners. So api passes every caller through and never answers 401 here.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), each
// route's sum in routes.ts.
import { HttpError } from "@githost/lib/http-error";
import * as Webhooks from "@githost/rest/webhooks";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

const noContent = (): Response => new Response(null, { status: 204 });

/**
 * @route GET /api/v3/repos/:owner/:repo/hooks
 * @route GET /api/v3/orgs/:org/hooks
 */
async function getHooks(
  call: RestCall,
  whose: Webhooks.Whose,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Webhooks.listHooks(deps, whose));
}

/**
 * @route POST /api/v3/repos/:owner/:repo/hooks
 * @route POST /api/v3/orgs/:org/hooks
 */
async function postHook(
  call: RestCall,
  whose: Webhooks.Whose,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const made = await Webhooks.createHook(
    deps,
    whose,
    await bodyOf(call.request),
  );
  return json(made, 201, {
    Location: made.url,
  });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/hooks/:hook_id
 * @route GET /api/v3/orgs/:org/hooks/:hook_id
 */
async function getHook(
  call: RestCall,
  whose: Webhooks.Whose,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, READ_METER);
  return json(await Webhooks.getHook(deps, whose, id));
}

/**
 * @route PATCH /api/v3/repos/:owner/:repo/hooks/:hook_id
 * @route PATCH /api/v3/orgs/:org/hooks/:hook_id
 */
async function patchHook(
  call: RestCall,
  whose: Webhooks.Whose,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, WRITE_METER);
  return json(
    await Webhooks.updateHook(deps, whose, id, await bodyOf(call.request)),
  );
}

/**
 * @route DELETE /api/v3/repos/:owner/:repo/hooks/:hook_id
 * @route DELETE /api/v3/orgs/:org/hooks/:hook_id
 */
async function deleteHook(
  call: RestCall,
  whose: Webhooks.Whose,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, WRITE_METER);
  await Webhooks.deleteHook(deps, whose, id);
  return noContent();
}

/**
 * @route GET /api/v3/repos/:owner/:repo/hooks/:hook_id/config
 * @route GET /api/v3/orgs/:org/hooks/:hook_id/config
 */
async function getHookConfig(
  call: RestCall,
  whose: Webhooks.Whose,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, READ_METER);
  return json(await Webhooks.getHookConfig(deps, whose, id));
}

/**
 * @route PATCH /api/v3/repos/:owner/:repo/hooks/:hook_id/config
 * @route PATCH /api/v3/orgs/:org/hooks/:hook_id/config
 */
async function patchHookConfig(
  call: RestCall,
  whose: Webhooks.Whose,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, WRITE_METER);
  return json(
    await Webhooks.updateHookConfig(
      deps,
      whose,
      id,
      await bodyOf(call.request),
    ),
  );
}

/**
 * @route POST /api/v3/repos/:owner/:repo/hooks/:hook_id/pings
 * @route POST /api/v3/orgs/:org/hooks/:hook_id/pings
 */
async function postPing(
  call: RestCall,
  whose: Webhooks.Whose,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, WRITE_METER);
  await Webhooks.pingHook(deps, whose, id);
  return noContent();
}

/**
 * @route GET /api/v3/repos/:owner/:repo/hooks/:hook_id/deliveries
 * @route GET /api/v3/orgs/:org/hooks/:hook_id/deliveries
 */
async function getDeliveries(
  call: RestCall,
  whose: Webhooks.Whose,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, READ_METER);
  const page = await Webhooks.listDeliveries(deps, whose, id, {
    ...pageQueryOf(call.url, "cursor"),
    status: call.url.searchParams.get("status") ?? undefined,
  });
  return pageResponse(deps.origin, call.url, page, "cursor");
}

/**
 * @route GET /api/v3/repos/:owner/:repo/hooks/:hook_id/deliveries/:delivery_id
 * @route GET /api/v3/orgs/:org/hooks/:hook_id/deliveries/:delivery_id
 */
async function getDelivery(
  call: RestCall,
  whose: Webhooks.Whose,
  hookId: string,
  deliveryId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const d = Webhooks.idOf(deliveryId);
  const deps = await depsOf(call, READ_METER);
  return json(await Webhooks.getDelivery(deps, whose, id, d));
}

/**
 * @route POST /api/v3/repos/:owner/:repo/hooks/:hook_id/deliveries/:delivery_id/attempts
 * @route POST /api/v3/orgs/:org/hooks/:hook_id/deliveries/:delivery_id/attempts
 */
async function postAttempt(
  call: RestCall,
  whose: Webhooks.Whose,
  hookId: string,
  deliveryId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const d = Webhooks.idOf(deliveryId);
  const deps = await depsOf(call, WRITE_METER);
  await Webhooks.redeliver(deps, whose, id, d);
  return json({}, 202);
}

const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method not allowed",
  });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** `s`: the path from `hooks` on. */
async function routeHooks(
  call: RestCall,
  method: string,
  whose: Webhooks.Whose,
  s: readonly string[],
): Promise<Response> {
  const [, id, c, d, e] = s;
  if (s.length === 1) {
    if (method === "GET") return await getHooks(call, whose);
    if (method === "POST") return await postHook(call, whose);
    return notAllowed();
  }
  if (id === undefined) return notFound();
  if (s.length === 2) {
    if (method === "GET") return await getHook(call, whose, id);
    if (method === "PATCH") return await patchHook(call, whose, id);
    if (method === "DELETE") return await deleteHook(call, whose, id);
    return notAllowed();
  }
  if (s.length === 3 && c === "config") {
    if (method === "GET") return await getHookConfig(call, whose, id);
    if (method === "PATCH") return await patchHookConfig(call, whose, id);
    return notAllowed();
  }
  if (s.length === 3 && c === "pings")
    return method === "POST" ? await postPing(call, whose, id) : notAllowed();
  if (s.length === 3 && c === "deliveries")
    return method === "GET"
      ? await getDeliveries(call, whose, id)
      : notAllowed();
  if (s.length === 4 && c === "deliveries" && d !== undefined)
    return method === "GET"
      ? await getDelivery(call, whose, id, d)
      : notAllowed();
  if (
    s.length === 5 &&
    c === "deliveries" &&
    d !== undefined &&
    e === "attempts"
  )
    return method === "POST"
      ? await postAttempt(call, whose, id, d)
      : notAllowed();
  return notFound();
}

export { routeHooks };
export { ofOrg, ofRepo } from "@githost/rest/webhooks";
