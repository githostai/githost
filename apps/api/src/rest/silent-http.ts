// A request about a repository that doesn't answer (githost#787): a reader is told which one, and anybody else
// what they'd be told of one that isn't there (@githost/rest/silent).
import {
  publicRepo,
  reads,
  repoByName,
  type DirectoryRepo,
  type Reads,
} from "@githost/directory/read";
import { isUnanswered } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import {
  byRepo,
  silentError,
  silentTo,
  type Silent,
} from "@githost/rest/silent";
import type { Bindings } from "../cloudflare.ts";
import { callerKnown, type RestCaller } from "./rest-ops.ts";

/** `/api/v3/repos/:owner/:repo` and all below it. */
const REPO_PATH = /^\/api\/v3\/repos\/([^/]+)\/([^/]+)/;

/**
 * What this caller may know of `repo`, in one subrequest at most. Signed out they read only a public one, which
 * the facts say: their answer never rests on the owner's Tenant, so it's the same whether that's silent or not.
 */
async function mayKnow(
  env: Bindings,
  { job, principal, seal }: RestCaller,
  repo: DirectoryRepo,
): Promise<Silent> {
  if (job?.repoId === repo.id) return "reader";
  if (principal === undefined)
    return (await publicRepo(reads(env.facts), repo.id).catch(() => false))
      ? "reader"
      : "hidden";
  // Its owner, with a token that isn't limited to some repositories.
  if (principal.id === repo.ownerId && principal.token === null)
    return "reader";
  return await silentTo({ TenantDomain: env.TenantDomain, token: seal }, repo);
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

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
    if (repo === undefined) return notFound();
    const may = await mayKnow(env, caller, repo);
    if (may === "hidden") return notFound();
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
