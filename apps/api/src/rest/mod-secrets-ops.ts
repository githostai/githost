// REST v3's mod secrets (githost#733), githost's own: …/mods/secrets[/:name], the Repo object's
// /push-hooks/secrets on the caller's seal. Which of the repository's Actions secrets which of its mods may
// send, and to which origins. The Repo decides who may (secrets:write, as for Actions secrets; an
// administrator to grant one), checks the origins and keeps the audit; a value is never here, since it
// stays the Actions secret's.
//
// Subrequests: the caller (CALLER_CALLS), the directory's row (1), the Repo (1, and 2 to grant one).
import { repoByName } from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import {
  grantModSecret,
  listModSecrets,
  revokeModSecret,
} from "@githost/repo/pushhooks-client";
import { signedIn } from "@githost/rest/names";
import { json } from "./rest-http.ts";
import { WRITE_METER, bodyOf, depsOf, type RestCall } from "./rest-ops.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};
const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method-not-allowed",
    message: "Method Not Allowed",
  });
};

/**
 * @route GET /api/v3/repos/:owner/:repo/mods/secrets
 * @route PUT /api/v3/repos/:owner/:repo/mods/secrets/:secret_name
 * @route DELETE /api/v3/repos/:owner/:repo/mods/secrets/:secret_name
 */
async function repoRoute(
  call: RestCall,
  owner: string,
  repo: string,
  rest: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const [name, ...more] = rest;
  if (more.length > 0) return notFound();
  const deps = await depsOf(call, WRITE_METER);
  signedIn(deps);
  // Before the name is looked up, as every other route reads it (rest/silent-http.ts unlessSilent).
  const body = method === "PUT" ? await bodyOf(call.request) : {};
  const id = (await repoByName(deps.directory, owner, repo))?.id ?? notFound();
  if (name === undefined) {
    if (method !== "GET") return notAllowed();
    const { secrets } = await listModSecrets(deps.collab, id);
    return json({
      total_count: secrets.length,
      secrets: secrets.map((s) => ({
        name: s.name,
        mods: s.mods,
        origins: s.origins,
        updated_at: iso(s.updatedAt),
      })),
    });
  }
  if (method === "DELETE") {
    await revokeModSecret(deps.collab, id, name);
    return new Response(null, { status: 204 });
  }
  if (method !== "PUT") return notAllowed();
  const made = await grantModSecret(deps.collab, id, name, body);
  return made ? json({}, 201) : new Response(null, { status: 204 });
}

export { repoRoute };
