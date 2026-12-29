// REST v3's Actions secrets and variables (GitHub's actions/secrets and actions/variables), each the
// Repo object's /ci/secrets or /ci/variables on the caller's seal: the Repo decides who may
// (secrets:write for every secret route; variables:read and a role here to read a variable,
// variables:write to change one), checks GitHub's names and caps, and keeps a secret sealed. api adds GitHub's shapes, paging
// and status codes. A secret's value is never answered.
//
// Subrequests: the caller (CALLER_CALLS), the directory's row (1), the Repo (1).
import { signedIn } from "@githost/rest/names";
import { iso } from "@githost/github-shapes/time";
import { paging, linkHeader, PagingError } from "@githost/github-shapes/paging";
import { HttpError } from "@githost/lib/http-error";
import {
  deleteSecret,
  deleteVariable,
  getSecret,
  getVariable,
  listSecrets,
  listVariables,
  putSecret,
  secretsKey,
  writeVariable,
} from "@githost/repo/ci-client";
import type * as Ci from "@githost/repo/ci";
import type { Deps } from "@githost/rest/deps";
import { repoByName, reposByIds } from "@githost/directory/read";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** The repository `owner/name`, or 404. */
async function repoIdOf(
  deps: Deps,
  owner: string,
  name: string,
): Promise<number> {
  const repo = await repoByName(deps.directory, owner, name);
  return repo?.id ?? notFound();
}

/** A repository as its path names it: `/repos/{owner}/{repo}/…`, or `/repositories/{id}/…`. */
type RepoOf =
  | { readonly owner: string; readonly name: string }
  | { readonly id: number };

/** The id of the repository `of` names, or 404. One call either way. */
async function idOf(deps: Deps, of: RepoOf): Promise<number> {
  if (!("id" in of)) return await repoIdOf(deps, of.owner, of.name);
  const repo = (await reposByIds(deps.directory, [of.id])).get(of.id);
  return repo?.id ?? notFound();
}

/** GitHub's `page` and `per_page` (422 when malformed), as the Repo's limit and offset. */
function pageOf(call: RestCall): { page: number; perPage: number } {
  try {
    return paging(call.url);
  } catch (e) {
    if (e instanceof PagingError)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: e.message,
      });
    throw e;
  }
}

/**
 * The deps of a route for signed-in callers: 401 for a stranger, before the repository is looked up,
 * so it says nothing of a private one; 403 for a job's token, which carries neither permission.
 */
async function askerOf(
  call: RestCall,
  meter: Parameters<typeof depsOf>[1] = WRITE_METER,
): Promise<Deps> {
  const deps = await depsOf(call, meter);
  signedIn(deps);
  return deps;
}

const secretShape = (s: Ci.SecretVal) => ({
  name: s.name,
  created_at: iso(s.createdAt),
  updated_at: iso(s.updatedAt),
});

const variableShape = (v: Ci.VariableVal) => ({
  name: v.name,
  value: v.value,
  created_at: iso(v.createdAt),
  updated_at: iso(v.updatedAt),
});

/** A page's answer with GitHub's Link header. */
function paged(
  deps: Deps,
  call: RestCall,
  p: { page: number; perPage: number },
  total: number,
  body: unknown,
): Response {
  const link = linkHeader(call.url, deps.origin, p, false, total);
  return json(body, 200, link === undefined ? {} : { Link: link });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/secrets
 * @route GET /api/v3/repos/:owner/:repo/environments/:environment_name/secrets
 */
async function getSecrets(
  call: RestCall,
  owner: string,
  name: string,
  environment: string | undefined,
): Promise<Response> {
  const deps = await askerOf(call);
  const p = pageOf(call);
  const id = await repoIdOf(deps, owner, name);
  const r = await listSecrets(
    deps.collab,
    id,
    environment,
    p.perPage,
    (p.page - 1) * p.perPage,
  );
  return paged(deps, call, p, r.totalCount, {
    total_count: r.totalCount,
    secrets: r.secrets.map(secretShape),
  });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/secrets/public-key
 * @route GET /api/v3/repos/:owner/:repo/environments/:environment_name/secrets/public-key
 */
async function getSecretsKey(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await askerOf(call);
  const k = await secretsKey(deps.collab, await repoIdOf(deps, owner, name));
  return json({ key_id: k.keyId, key: k.key });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/secrets/:secret_name
 * @route GET /api/v3/repos/:owner/:repo/environments/:environment_name/secrets/:secret_name
 */
async function getOneSecret(
  call: RestCall,
  owner: string,
  name: string,
  secret: string,
  environment: string | undefined,
): Promise<Response> {
  const deps = await askerOf(call);
  return json(
    secretShape(
      await getSecret(
        deps.collab,
        await repoIdOf(deps, owner, name),
        environment,
        secret,
      ),
    ),
  );
}

/**
 * @route PUT /api/v3/repos/:owner/:repo/actions/secrets/:secret_name
 * @route PUT /api/v3/repos/:owner/:repo/environments/:environment_name/secrets/:secret_name
 */
async function putOneSecret(
  call: RestCall,
  owner: string,
  name: string,
  secret: string,
  environment: string | undefined,
): Promise<Response> {
  const deps = await askerOf(call);
  const body = await bodyOf(call.request);
  const made = await putSecret(
    deps.collab,
    await repoIdOf(deps, owner, name),
    environment,
    secret,
    body,
  );
  return made ? json({}, 201) : new Response(null, { status: 204 });
}

/**
 * @route DELETE /api/v3/repos/:owner/:repo/actions/secrets/:secret_name
 * @route DELETE /api/v3/repos/:owner/:repo/environments/:environment_name/secrets/:secret_name
 */
async function deleteOneSecret(
  call: RestCall,
  owner: string,
  name: string,
  secret: string,
  environment: string | undefined,
): Promise<Response> {
  const deps = await askerOf(call);
  await deleteSecret(
    deps.collab,
    await repoIdOf(deps, owner, name),
    environment,
    secret,
  );
  return new Response(null, { status: 204 });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/variables
 * @route GET /api/v3/repos/:owner/:repo/environments/:environment_name/variables
 * @route GET /api/v3/repositories/:id/environments/:environment_name/variables
 */
async function getVariables(
  call: RestCall,
  of: RepoOf,
  environment: string | undefined,
): Promise<Response> {
  const deps = await askerOf(call, READ_METER);
  const p = pageOf(call);
  const id = await idOf(deps, of);
  const r = await listVariables(
    deps.collab,
    id,
    environment,
    p.perPage,
    (p.page - 1) * p.perPage,
  );
  return paged(deps, call, p, r.totalCount, {
    total_count: r.totalCount,
    variables: r.variables.map(variableShape),
  });
}

/**
 * @route POST /api/v3/repos/:owner/:repo/actions/variables
 * @route POST /api/v3/repos/:owner/:repo/environments/:environment_name/variables
 * @route POST /api/v3/repositories/:id/environments/:environment_name/variables
 */
async function postVariable(
  call: RestCall,
  of: RepoOf,
  environment: string | undefined,
): Promise<Response> {
  const deps = await askerOf(call);
  const body = await bodyOf(call.request);
  await writeVariable(
    deps.collab,
    await idOf(deps, of),
    environment,
    undefined,
    body,
  );
  return json({}, 201);
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/variables/:name
 * @route GET /api/v3/repos/:owner/:repo/environments/:environment_name/variables/:name
 * @route GET /api/v3/repositories/:id/environments/:environment_name/variables/:name
 */
async function getOneVariable(
  call: RestCall,
  of: RepoOf,
  variable: string,
  environment: string | undefined,
): Promise<Response> {
  const deps = await askerOf(call, READ_METER);
  return json(
    variableShape(
      await getVariable(
        deps.collab,
        await idOf(deps, of),
        environment,
        variable,
      ),
    ),
  );
}

/**
 * @route PATCH /api/v3/repos/:owner/:repo/actions/variables/:name
 * @route PATCH /api/v3/repos/:owner/:repo/environments/:environment_name/variables/:name
 * @route PATCH /api/v3/repositories/:id/environments/:environment_name/variables/:name
 */
async function patchVariable(
  call: RestCall,
  of: RepoOf,
  variable: string,
  environment: string | undefined,
): Promise<Response> {
  const deps = await askerOf(call);
  const body = await bodyOf(call.request);
  await writeVariable(
    deps.collab,
    await idOf(deps, of),
    environment,
    variable,
    body,
  );
  return new Response(null, { status: 204 });
}

/**
 * @route DELETE /api/v3/repos/:owner/:repo/actions/variables/:name
 * @route DELETE /api/v3/repos/:owner/:repo/environments/:environment_name/variables/:name
 * @route DELETE /api/v3/repositories/:id/environments/:environment_name/variables/:name
 */
async function deleteOneVariable(
  call: RestCall,
  of: RepoOf,
  variable: string,
  environment: string | undefined,
): Promise<Response> {
  const deps = await askerOf(call);
  await deleteVariable(
    deps.collab,
    await idOf(deps, of),
    environment,
    variable,
  );
  return new Response(null, { status: 204 });
}

export type { RepoOf };
export {
  deleteOneSecret,
  deleteOneVariable,
  getOneSecret,
  getOneVariable,
  getSecrets,
  getSecretsKey,
  getVariables,
  patchVariable,
  postVariable,
  putOneSecret,
};
