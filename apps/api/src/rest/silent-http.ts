// A request about a repository that doesn't answer (githost#787): a reader is told which one, and anybody else
// what they'd be told of one that isn't there (@githost/rest/silent).
import { repoByName, type Reads } from "@githost/directory/read";
import { isUnanswered } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import { byRepo, silentError, silentTo } from "@githost/rest/silent";
import type { Bindings } from "../cloudflare.ts";
import { callerKnown } from "./rest-ops.ts";

/** `/api/v3/repos/:owner/:repo` and all below it. */
const REPO_PATH = /^\/api\/v3\/repos\/([^/]+)\/([^/]+)/;

/**
 * What to answer with for `error`: itself, unless it's a call that got no answer in a request about one
 * repository. At most two subrequests more: its name in the directory, and its owner's Tenant.
 */
async function silenceFor(
  call: {
    readonly env: Bindings;
    readonly directory: Reads;
    readonly request: Request;
    readonly url: URL;
  },
  error: unknown,
): Promise<unknown> {
  if (!isUnanswered(error)) return error;
  const { env, request, url } = call;
  const wrote = request.method !== "GET" && request.method !== "HEAD";
  const generic = silentError(undefined, wrote);
  generic.cause = error;
  const [, owner, name] = REPO_PATH.exec(url.pathname) ?? [];
  // Nobody known yet: who they are is what went unanswered, whatever they asked for.
  const caller = callerKnown(request);
  if (owner === undefined || name === undefined || caller === undefined)
    return generic;
  try {
    const repo = await repoByName(
      call.directory,
      decodeURIComponent(owner),
      decodeURIComponent(name),
    );
    if (repo === undefined) return generic;
    const may =
      caller.job?.repoId === repo.id
        ? "reader"
        : await silentTo(
            {
              TenantDomain: env.TenantDomain,
              token: caller.job === undefined ? caller.seal : undefined,
            },
            repo,
          );
    if (may === "hidden")
      return new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
    if (may === "unsure" || !byRepo(error)) return generic;
    const named = silentError(repo.owner + "/" + repo.name, wrote);
    named.cause = error;
    return named;
  } catch (e) {
    console.error("silent: couldn't tell who may know:", e);
    return generic;
  }
}

export { silenceFor };
