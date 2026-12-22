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
//   PATCH /api/v3/user/codespaces/:name                   {display_name, machine}: one of their own changed; an agent's machine takes its size from its agent
//   GET  /api/v3/user/codespaces/:name/machines           {total_count, machines}
//   GET  /api/v3/repos/:owner/:repo/codespaces/machines   the same, for a repository the caller reads
//   GET  /api/v3/repos/:owner/:repo/codespaces/devcontainers  ?ref=: {total_count, devcontainers}, what one there can be set up by
//   GET  /api/v3/repositories/:id/codespaces/machines, …/devcontainers   the same two by the repository's id, as gh asks
// Thin routes: the agent's Account decides who may. Subrequests: the caller (CALLER_CALLS), then rest's
// (its BOUNDS).
import * as Codespaces from "@githost/rest/codespaces";
import * as OwnCodespaces from "@githost/rest/own-codespaces";
import { repoNamed } from "@githost/rest/names";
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

/** @route PATCH /api/v3/user/codespaces/:name */
async function patchCodespace(call: RestCall, name: string): Promise<Response> {
  if (!OwnCodespaces.isOwnName(name))
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "An agent's machine takes its name and size from its agent: change the agent",
    });
  const { deps, narrowed } = await narrowedDeps(call, WRITE_METER);
  return json(
    await OwnCodespaces.changeOwnCodespace(
      deps,
      name,
      await bodyOf(call.request),
      narrowed,
    ),
  );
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
  if (OwnCodespaces.isOwnName(name)) {
    const { deps, narrowed } = await narrowedDeps(call, READ_METER);
    await OwnCodespaces.getOwnCodespaceOf(deps, name, narrowed);
    return json(Codespaces.machinesBody());
  }
  return json(
    await Codespaces.codespaceMachines(await depsOf(call, READ_METER), name),
  );
}

/** A repository as a path names it: by `owner/name`, or by its id, as gh asks before it makes a codespace. */
type AskedOf =
  | { readonly owner: string; readonly name: string }
  | { readonly id: number };

/**
 * @route GET /api/v3/repos/:owner/:repo/codespaces/machines
 * @route GET /api/v3/repositories/:id/codespaces/machines
 */
async function getRepoMachines(call: RestCall, of: AskedOf): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const { owner, name } = "id" in of ? await repoNamed(deps, of.id) : of;
  return json(await Codespaces.repoMachines(deps, owner, name));
}

/**
 * @route GET /api/v3/repos/:owner/:repo/codespaces/devcontainers
 * @route GET /api/v3/repositories/:id/codespaces/devcontainers
 */
async function getDevcontainers(
  call: RestCall,
  of: AskedOf,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const { owner, name } = "id" in of ? await repoNamed(deps, of.id) : of;
  const ref = call.url.searchParams.get("ref");
  return json(
    await Codespaces.repoDevcontainers(
      deps,
      owner,
      name,
      ref === "" ? null : ref,
    ),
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
    if (method === "PATCH") return await patchCodespace(call, name);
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

/**
 * What `gh codespace create` asks of a repository first: the machine types (`machines`) and the setups there
 * (`devcontainers`). Undefined for any other path under its `codespaces`.
 */
async function routeBeforeMaking(
  call: RestCall,
  method: string,
  of: AskedOf,
  tail: readonly string[],
): Promise<Response | undefined> {
  const [, what, ...more] = tail;
  if (more.length > 0 || (what !== "machines" && what !== "devcontainers"))
    return undefined;
  if (method !== "GET") throw notAllowed();
  return what === "machines"
    ? await getRepoMachines(call, of)
    : await getDevcontainers(call, of);
}

/** `/repos/:owner/:repo/codespaces` and what's under it; undefined for any path this doesn't serve. */
async function routeRepoCodespaces(
  call: RestCall,
  method: string,
  owner: string,
  repo: string,
  tail: readonly string[],
): Promise<Response | undefined> {
  if (tail[0] !== "codespaces") return undefined;
  if (tail.length > 1)
    return await routeBeforeMaking(call, method, { owner, name: repo }, tail);
  if (method === "POST") return await postRepoCodespace(call, owner, repo);
  if (method !== "GET") throw notAllowed();
  return await getRepoCodespaces(call, owner, repo);
}

/** `/repositories/:id/codespaces/…`; undefined for any path this doesn't serve. */
async function routeRepositoryCodespaces(
  call: RestCall,
  method: string,
  id: string,
  tail: readonly string[],
): Promise<Response | undefined> {
  const n = Number(id);
  if (tail[0] !== "codespaces" || !/^[1-9]\d*$/.test(id)) return undefined;
  if (!Number.isSafeInteger(n)) return undefined;
  return await routeBeforeMaking(call, method, { id: n }, tail);
}

export { routeRepoCodespaces, routeRepositoryCodespaces, routeUserCodespaces };
