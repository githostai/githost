// GitHub's Codespaces REST over a person's own codespaces (program#474; @githost/rest/own-codespaces) and
// githost's agents' machines (program#394; @githost/rest/codespaces says what a codespace is here, its name
// and its states). A name says which it is (own-codespaces.ts isOwnName):
//   POST /api/v3/user/codespaces                          {repository_id, ref, machine, …}: one of the caller's own, 201
//   POST /api/v3/repos/:owner/:repo/codespaces            the same, on that repository
//   GET  /api/v3/user/codespaces                          ?repository_id=&per_page=&after=: {total_count, codespaces}
//   GET  /api/v3/repos/:owner/:repo/codespaces            the same, for that repository
//   GET  /api/v3/user/codespaces/:name                    one; ?internal=true adds an agent machine's `connection`
//   POST /api/v3/user/codespaces/:name/start              one of their own started; an agent's machine woken, the agent left asleep
//   POST /api/v3/user/codespaces/:name/stop               one of their own stopped; an asleep agent's machine down, 409 while it works
//   DELETE /api/v3/user/codespaces/:name                  one of their own deleted, 202; an agent's machine goes with its agent
//   GET  /api/v3/user/codespaces/:name/machines           {total_count, machines}
//   GET  /api/v3/repos/:owner/:repo/codespaces/machines   the same, for a repository the caller reads
// Thin routes: the agent's Account decides who may. Subrequests: the caller (CALLER_CALLS), then rest's
// (its BOUNDS).
import * as Codespaces from "@githost/rest/codespaces";
import * as OwnCodespaces from "@githost/rest/own-codespaces";
import { HttpError } from "@githost/lib/http-error";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  depsFor,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import type { Deps } from "@githost/rest/deps";
import type { Meter } from "@githost/lib/ratelimit";
import { json, linkedResponse, pageQueryOf } from "./rest-http.ts";

const notAllowed = (): HttpError =>
  new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });

/** `?repository_id=`, a whole number, or null. */
function repositoryIdOf(url: URL): number | null {
  const raw = url.searchParams.get("repository_id");
  if (raw === null || raw === "") return null;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "repository_id must be a repository's id",
    });
  return id;
}

/**
 * The call's deps, and whether its caller holds a fine-grained token, which a person's own codespaces are
 * narrowed to the repositories of (a full-access token's or a signed-in caller's `token` is null).
 */
async function narrowedDeps(
  call: RestCall,
  meter: Meter,
): Promise<{ readonly deps: Deps; readonly narrowed: boolean }> {
  const caller = await callerOf(call, meter);
  return {
    deps: await depsFor(call, caller),
    narrowed: (caller.principal?.token ?? null) !== null,
  };
}

/** @route GET /api/v3/user/codespaces */
async function getUserCodespaces(call: RestCall): Promise<Response> {
  const { deps, narrowed } = await narrowedDeps(call, READ_METER);
  const id = repositoryIdOf(call.url);
  const page = await Codespaces.listOwnCodespaces(
    deps,
    pageQueryOf(call.url),
    id === null ? null : { id },
    narrowed,
  );
  return linkedResponse(deps.origin, call.url, page.body, page.next);
}

/** @route GET /api/v3/repos/:owner/:repo/codespaces */
async function getRepoCodespaces(
  call: RestCall,
  owner: string,
  repo: string,
): Promise<Response> {
  const { deps, narrowed } = await narrowedDeps(call, READ_METER);
  const page = await Codespaces.listOwnCodespaces(
    deps,
    pageQueryOf(call.url),
    { owner, name: repo },
    narrowed,
  );
  return linkedResponse(deps.origin, call.url, page.body, page.next);
}

/** @route POST /api/v3/user/codespaces */
async function postUserCodespace(call: RestCall): Promise<Response> {
  return json(
    await OwnCodespaces.createOwnCodespace(
      await depsOf(call, WRITE_METER),
      undefined,
      await bodyOf(call.request),
    ),
    201,
  );
}

/** @route POST /api/v3/repos/:owner/:repo/codespaces */
async function postRepoCodespace(
  call: RestCall,
  owner: string,
  repo: string,
): Promise<Response> {
  return json(
    await OwnCodespaces.createOwnCodespace(
      await depsOf(call, WRITE_METER),
      { owner, name: repo },
      await bodyOf(call.request),
    ),
    201,
  );
}

/** @route DELETE /api/v3/user/codespaces/:name */
async function deleteCodespace(
  call: RestCall,
  name: string,
): Promise<Response> {
  if (!OwnCodespaces.isOwnName(name))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "An agent's machine goes with its agent: retire the agent",
    });
  await OwnCodespaces.deleteOwnCodespace(await depsOf(call, WRITE_METER), name);
  return new Response(null, { status: 202 });
}

/** @route GET /api/v3/user/codespaces/:name */
async function getCodespace(call: RestCall, name: string): Promise<Response> {
  // gh's `?internal=true`: with `connection`, the tunnel tokens minted for this reader.
  const internal = call.url.searchParams.get("internal") === "true";
  if (OwnCodespaces.isOwnName(name)) {
    const { deps, narrowed } = await narrowedDeps(call, READ_METER);
    const res = json(
      await OwnCodespaces.getOwnCodespaceOf(deps, name, narrowed, internal),
    );
    if (internal) res.headers.set("cache-control", "no-store");
    return res;
  }
  const res = json(
    await Codespaces.getOwnCodespace(
      await depsOf(call, READ_METER),
      name,
      internal,
    ),
  );
  if (internal) res.headers.set("cache-control", "no-store");
  return res;
}

/** @route POST /api/v3/user/codespaces/:name/start */
async function postStart(call: RestCall, name: string): Promise<Response> {
  try {
    return await startOf(call, name);
  } catch (error) {
    // Past a limit for the month, GitHub answers a start 402, and a create 403.
    if (error instanceof HttpError && error.type === "over-limit")
      throw new HttpError({
        status: 402,
        type: error.type,
        message: error.message,
        planLimit: error.planLimit,
        code: error.code,
      });
    throw error;
  }
}

async function startOf(call: RestCall, name: string): Promise<Response> {
  if (OwnCodespaces.isOwnName(name)) {
    const { deps, narrowed } = await narrowedDeps(call, WRITE_METER);
    return json(
      await OwnCodespaces.actOnOwnCodespace(deps, name, "start", narrowed),
    );
  }
  return json(
    await Codespaces.actOnCodespace(
      await depsOf(call, WRITE_METER),
      name,
      "start",
    ),
  );
}

/** @route POST /api/v3/user/codespaces/:name/stop */
async function postStop(call: RestCall, name: string): Promise<Response> {
  if (OwnCodespaces.isOwnName(name)) {
    const { deps, narrowed } = await narrowedDeps(call, WRITE_METER);
    return json(
      await OwnCodespaces.actOnOwnCodespace(deps, name, "stop", narrowed),
    );
  }
  return json(
    await Codespaces.actOnCodespace(
      await depsOf(call, WRITE_METER),
      name,
      "stop",
    ),
  );
}

/** @route GET /api/v3/user/codespaces/:name/machines */
async function getMachines(call: RestCall, name: string): Promise<Response> {
  return json(
    await Codespaces.codespaceMachines(await depsOf(call, READ_METER), name),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/codespaces/machines */
async function getRepoMachines(
  call: RestCall,
  owner: string,
  repo: string,
): Promise<Response> {
  return json(
    await Codespaces.repoMachines(await depsOf(call, READ_METER), owner, repo),
  );
}

/**
 * The `/user/codespaces…` paths this serves, by their segments after `user` (`codespaces`, then a name
 * and an act); undefined for one it doesn't (`/user/codespaces/secrets…` is keys').
 */
async function routeUserCodespaces(
  call: RestCall,
  method: string,
  tail: readonly string[],
): Promise<Response | undefined> {
  const [name, act, ...more] = tail;
  if (name === undefined) {
    if (method === "POST") return await postUserCodespace(call);
    if (method !== "GET") throw notAllowed();
    return await getUserCodespaces(call);
  }
  if (name === "secrets" || name === "machines" || more.length > 0)
    return undefined;
  if (act === undefined) {
    if (method === "DELETE") return await deleteCodespace(call, name);
    if (method !== "GET") throw notAllowed();
    return await getCodespace(call, name);
  }
  if (act === "start" || act === "stop") {
    if (method !== "POST") throw notAllowed();
    return act === "start"
      ? await postStart(call, name)
      : await postStop(call, name);
  }
  if (act === "machines") {
    if (method !== "GET") throw notAllowed();
    return await getMachines(call, name);
  }
  return undefined;
}

/** `/repos/:owner/:repo/codespaces` and `…/machines`; undefined for any other path under it. */
async function routeRepoCodespaces(
  call: RestCall,
  method: string,
  owner: string,
  repo: string,
  tail: readonly string[],
): Promise<Response | undefined> {
  if (tail[0] !== "codespaces") return undefined;
  if (tail.length === 1 && method === "POST")
    return await postRepoCodespace(call, owner, repo);
  if (tail.length === 1 || (tail.length === 2 && tail[1] === "machines")) {
    if (method !== "GET") throw notAllowed();
    return tail.length === 1
      ? await getRepoCodespaces(call, owner, repo)
      : await getRepoMachines(call, owner, repo);
  }
  return undefined;
}

export { routeRepoCodespaces, routeUserCodespaces };
