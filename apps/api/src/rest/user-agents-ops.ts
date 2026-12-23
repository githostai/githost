// The caller's own agents at main's /user/agents (@githost/rest/agents; docs/api/agents.md):
// - `GET /user/agents`: a person's agents, with what each reaches and when it last acted; an
//   agent's, those it made. Link-paged by name. With `?sort=tree|changed|status` (and `below=`, `creator=`,
//   `ready_for_you=true`), the listing rows (docs/contributing/agents.md#the-row-every-list-reads): state, stop, run, spend, status.
// - `DELETE /user/agents/:login`: revoke one of a person's agents (and those it made). 204.
// - `PATCH /user/agents/:login {rate_limit}`: cap one's core and graphql rate limits; `{runs_on}`: where it runs.
// - `POST /user/agents/:login/restore`: restore one, with the new token auth issued it.
// `:login` is the agent's name or `owner/name` (one segment, `owner%2Fname`). The owner's Account
// decides who may. Subrequests: the caller (CALLER_CALLS), then rest's (its BOUNDS, 3).
import { HttpError } from "@githost/lib/http-error";
import * as Agents from "@githost/rest/agents";
import * as Home from "@githost/rest/home";
import * as Spent from "@githost/rest/spent";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";

/** @route GET /api/v3/user/agents */
async function getAgents(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const ask = Agents.listingAskOf(call.url.searchParams);
  const page =
    ask === null
      ? await Agents.listOwnAgents(deps, pageQueryOf(call.url))
      : await Agents.listOwnListing(deps, ask, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route DELETE /api/v3/user/agents/:login */
async function deleteAgent(call: RestCall, login: string): Promise<Response> {
  await Agents.revokeOwnAgent(await depsOf(call, WRITE_METER), login);
  return new Response(null, { status: 204 });
}

/** @route PATCH /api/v3/user/agents/:login {rate_limit} or {runs_on} */
async function patchAgent(call: RestCall, login: string): Promise<Response> {
  const body = await bodyOf(call.request);
  if (body["runs_on"] !== undefined) {
    // One at a time: each is its own write, at another object, and one could fail after the other.
    if (body["rate_limit"] !== undefined)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "change runs_on or rate_limit, one at a time",
      });
    return json(
      await Agents.placeOwnAgent(
        await depsOf(call, WRITE_METER),
        login,
        body["runs_on"],
      ),
    );
  }
  return json(
    await Agents.capOwnAgent(
      await depsOf(call, WRITE_METER),
      login,
      body["rate_limit"],
    ),
  );
}

/** @route POST /api/v3/user/agents/:login/restore */
async function postRestore(call: RestCall, login: string): Promise<Response> {
  return json(
    await Agents.restoreOwnAgent(await depsOf(call, WRITE_METER), login),
  );
}

/** @route GET /api/v3/user/home/stops */
async function getHomeStops(call: RestCall): Promise<Response> {
  return json(await Home.homeStops(await depsOf(call, READ_METER)));
}

/** @route GET /api/v3/user/home/needs */
async function getHomeNeeds(call: RestCall): Promise<Response> {
  const need = call.url.searchParams.get("need");
  return json(
    await Home.homeNeeds(
      await depsOf(call, READ_METER),
      need === null
        ? undefined
        : { need, why: call.url.searchParams.get("why") },
    ),
  );
}

/** @route GET /api/v3/user/home/spend */
async function getHomeSpend(call: RestCall): Promise<Response> {
  return json(
    await Home.homeSpend(
      await depsOf(call, READ_METER),
      call.url.searchParams.get("time_zone"),
    ),
  );
}

/** @route GET /api/v3/user/spend */
async function getSpend(call: RestCall): Promise<Response> {
  const { searchParams } = call.url;
  return json(
    await Spent.spent(await depsOf(call, READ_METER), {
      timeZone: searchParams.get("time_zone"),
      days: Spent.daysAsked(searchParams.get("days")),
      day: Spent.dayAsked(searchParams.get("day")),
    }),
  );
}

/** @route GET /api/v3/user/home/statuses */
async function getHomeStatuses(call: RestCall): Promise<Response> {
  return json(
    await Home.homeStatuses(
      await depsOf(call, READ_METER),
      pageQueryOf(call.url),
    ),
  );
}

export {
  deleteAgent,
  getAgents,
  getHomeSpend,
  getSpend,
  getHomeStatuses,
  getHomeStops,
  getHomeNeeds,
  patchAgent,
  postRestore,
};
