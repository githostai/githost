// The goals aspect's HTTP surface (goals-routes.ts).
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { openedOf } from "../issues/issues-http.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as GoalsOps from "./goals-ops.ts";
import { GOALS_ROUTES } from "./goals-routes.ts";

async function routeGoals(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(GOALS_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const told = GoalsOps.parseTold(await request.json());
  if (told === undefined)
    throw new HttpError({ status: 400, message: "Not an agent's goal" });
  await GoalsOps.tell(access, told);
  return new Response(null, { status: 204 });
}

export { routeGoals };
