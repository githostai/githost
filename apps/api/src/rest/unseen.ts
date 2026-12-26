// One answer for a repository the caller can't see and for a name nothing has. A route may look at the
// request, or at the item it names, before its Domain says who may ask, and its refusal would then say
// that a private repository is there. So a refusal under a repository's path goes out only once the
// caller is shown to see the repository: otherwise it's the not found a name nothing has gets. One
// rule on the way out, for every route, so a new one can't forget it.
//
// It asks only after a refusal (REFUSAL_CALLS), never on a success: each Domain still decides who may
// do what, and an answer that isn't a refusal is its route's own to get right
// (tests/system/repository-access.test.ts asks every route).
import { HttpError } from "@githost/lib/http-error";
import { seenRepo } from "@githost/rest/names";
import { depsKnown, type RestCall } from "./rest-ops.ts";

const REPOSITORY = /^\/api\/(?:v3\/)?repos\/([^/]+)\/([^/]+)(?:\/([^/]+))?/;

/**
 * A site administrator exports and restores repositories they hold no role on, so seeing one isn't
 * what those take: RepoService decides, with the same not found (export-ops.ts).
 */
const ADMINISTRATORS: ReadonlySet<string> = new Set(["export", "restore"]);

function decoded(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** Whether a refusal could say more than that there's nothing here. */
const tells = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 401 && status !== 429;

/** The not found a name nothing has gets, as it is: there's nothing to ask. */
const isNotFound = (e: HttpError): boolean =>
  e.status === 404 && e.type === "not-found" && e.message === "Not Found";

/**
 * Throws the not found where a refusal of `status` is about a repository the caller can't see, and
 * whatever goes wrong in asking, so a refusal never goes out unchecked. A request no route asked the
 * caller of was refused before anything was looked up. 2 calls, or none; 4 when the request outlasted
 * the caller's seal.
 */
async function refuseUnseen(call: RestCall, status: number): Promise<void> {
  if (!tells(status)) return;
  const [, owner, name, area] = REPOSITORY.exec(call.url.pathname) ?? [];
  if (owner === undefined || name === undefined) return;
  if (area !== undefined && ADMINISTRATORS.has(area)) return;
  const [o, n] = [decoded(owner), decoded(name)];
  if (o === undefined || n === undefined) return;
  const deps = await depsKnown(call);
  if (deps !== undefined) await seenRepo(deps, o, n);
}

/** `route`'s answer, or its refusal where the caller sees the repository (refuseUnseen). */
async function answerSeen(
  call: RestCall,
  route: () => Promise<Response>,
): Promise<Response> {
  let response: Response;
  try {
    response = await route();
  } catch (error) {
    if (error instanceof HttpError && !isNotFound(error))
      await refuseUnseen(call, error.status);
    throw error;
  }
  try {
    await refuseUnseen(call, response.status);
  } catch (error) {
    await response.body?.cancel();
    throw error;
  }
  return response;
}

export { answerSeen };
