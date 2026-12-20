// Repo's `/code/index` (search-routes.ts), which the code aspect's router hands on: an admin asks for
// the code index to be built again from nothing.
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { indexHeld } from "../code/code-ops.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as SearchOps from "./search-ops.ts";
import { SEARCH_ROUTES } from "./search-routes.ts";

async function routeSearch(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(SEARCH_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  await can(access, "members:admin");
  const { sql, storage } = access.context;
  storage.transactionSync(() => {
    SearchOps.startOver(sql, Date.now());
  });
  return json(indexHeld(sql), 202);
}

export { routeSearch };
