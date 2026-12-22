// A request about a repository that doesn't answer (githost#787): a reader is told which one, and anybody else
// what they'd be told of one that isn't there (@githost/rest/silent).
import {
  hiddenToStrangers,
  namedRepo,
  publicRepo,
  reads,
  repoByName,
  type DirectoryRepo,
  type NamedRepo,
  type Reads,
} from "@githost/directory/read";
import {
  type Outcome,
  QUIET_MS,
  strangersAnswer,
  unlessHidden,
} from "@githost/lib/answer-within";
import { isUnanswered } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import {
  byRepo,
  silentError,
  silentTo,
  type Silent,
} from "@githost/rest/silent";
import type { Bindings } from "../cloudflare.ts";
import { callerKnown, callerSoon, type RestCaller } from "./rest-ops.ts";

/** `/api/v3/repos/:owner/:repo` and all below it. */
const REPO_PATH = /^\/api\/v3\/repos\/([^/]+)\/([^/]+)(?:\/([^/]+))?/;

/** A site administrator's, on repositories they hold no role on (unseen.ts): RepoService decides. */
const ADMINISTRATORS: ReadonlySet<string> = new Set(["export", "restore"]);

/**
 * What this caller may know of `repo`, in one subrequest at most. Signed out they read only a public one, which
 * the facts say: their answer never rests on the owner's Tenant, so it's the same whether that's silent or not.
 */
async function mayKnow(
  env: Bindings,
  { job, principal, seal }: RestCaller,
  repo: NamedRepo,
): Promise<Silent> {
  if (job?.repoId === repo.id) return "reader";
  if (principal === undefined)
    return (await publicRepo(reads(env.facts), repo.shownAs).catch(() => false))
      ? "reader"
      : "hidden";
  // Its owner, with a token that isn't limited to some repositories.
  if (principal.id === repo.ownerId && principal.token === null)
    return "reader";
  return await silentTo(
    { TenantDomain: env.TenantDomain, token: seal },
    { id: repo.shownAs, ownerId: repo.ownerId },
  );
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/**
 * What to answer with for `error`: itself, unless it's a call that got no answer in a request about one
 * repository. At most three subrequests more: the directory's two reads of its name, and its owner's Tenant.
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
  // GraphQL is always a POST, and answers for itself once it has begun to run (graphql-ops.ts).
  const wrote =
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    url.pathname !== "/api/graphql";
  const generic = silentError(undefined, wrote);
  generic.cause = error;
  const [, owner, name] = REPO_PATH.exec(url.pathname) ?? [];
  // Nobody known yet: who they are is what went unanswered, whatever they asked for.
  const caller = callerKnown(request);
  if (owner === undefined || name === undefined || caller === undefined)
    return generic;
  try {
    const [o, n] = [decodeURIComponent(owner), decodeURIComponent(name)];
    const [repo, named] = await Promise.all([
      repoByName(call.directory, o, n),
      namedRepo(call.directory, o, n),
    ]);
    if (repo === undefined || named === undefined) return notFound();
    const may = await mayKnow(env, caller, named);
    if (may === "hidden") return notFound();
    if (may === "unsure" || !byRepo(error)) return generic;
    const byName = silentError(repo.owner + "/" + repo.name, wrote);
    byName.cause = error;
    return byName;
  } catch (e) {
    console.error("silent: couldn't tell who may know:", e);
    return generic;
  }
}

/** Whether a signed-out reader's answer is a refusal that could tell a name from another: not one they'd get for any name. */
function saysMore(outcome: Outcome<Response>): boolean {
  if (!outcome.ok && !(outcome.error instanceof HttpError)) return true;
  const status = outcome.ok
    ? outcome.value.status
    : outcome.error instanceof HttpError
      ? outcome.error.status
      : 500;
  return status >= 400 && status !== 401 && status !== 429;
}

interface RepoCall {
  readonly env: Bindings;
  readonly directory: Reads;
  readonly request: Request;
  readonly url: URL;
}

/**
 * `route`'s answer to a request about one repository, or the not found as soon as somebody else says its
 * caller may not know of it: one that's quiet would otherwise be told from a name nothing has by the wait.
 * Signed out, the facts say so beside the route, for every name, and every not found takes as long; signed in, its owner's Tenant, asked only
 * once the route has been quiet a while. At most BESIDE_CALLS (routes.ts).
 */
async function unlessSilent(
  { env, directory, request, url }: RepoCall,
  route: () => Promise<Response>,
): Promise<Response> {
  const [, owner, name, area] = REPO_PATH.exec(url.pathname) ?? [];
  if (
    owner === undefined ||
    name === undefined ||
    (area !== undefined && ADMINISTRATORS.has(area))
  )
    return await route();
  const began = Date.now();
  const soon = callerSoon(request);
  const routed = route();
  const named = async () =>
    await namedRepo(
      directory,
      decodeURIComponent(owner),
      decodeURIComponent(name),
    );
  // Signed out, or a CI job at a repository that isn't its own, which reads as somebody signed out does.
  let strangers: Promise<boolean | undefined> | undefined;
  const hiddenToThem = ({ job }: RestCaller): Promise<boolean | undefined> =>
    (strangers ??= named().then(
      async (r) =>
        (r === undefined || job?.repoId !== r.id) &&
        (await hiddenToStrangers(reads(env.facts), r)),
    ));
  const missing = (): never => {
    throw notFound();
  };
  const signedOut = strangersAnswer(
    routed,
    began,
    async () => {
      const caller = await soon;
      return caller.principal === undefined && (await hiddenToThem(caller));
    },
    (outcome) => {
      const caller = callerKnown(request);
      return (
        caller !== undefined &&
        caller.principal === undefined &&
        saysMore(outcome)
      );
    },
    missing,
  );
  return await unlessHidden(
    signedOut,
    QUIET_MS,
    async () => {
      const { principal, seal } = await soon;
      if (principal === undefined) return false;
      const repo = await named();
      if (repo === undefined) return false;
      if (principal.id === repo.ownerId && principal.token === null)
        return false;
      return (
        (await silentTo(
          { TenantDomain: env.TenantDomain, token: seal },
          { id: repo.shownAs, ownerId: repo.ownerId },
        )) === "hidden"
      );
    },
    missing,
  );
}

/**
 * `read`, GraphQL's opening of `repo` as its caller, before anything runs: what REST says of one that doesn't
 * answer. Two subrequests more, once it has been quiet a while: the directory's, since a wiki's repository
 * answers for it, and the facts or the owner's Tenant.
 */
async function openUnlessSilent<T>(
  { env, directory }: Pick<RepoCall, "env" | "directory">,
  caller: RestCaller,
  repo: DirectoryRepo,
  read: Promise<T>,
): Promise<T> {
  let known: Promise<Silent> | undefined;
  const may = (): Promise<Silent> =>
    (known ??= namedRepo(directory, repo.owner, repo.name).then((named) =>
      named === undefined ? "hidden" : mayKnow(env, caller, named),
    ));
  try {
    return await unlessHidden(
      read,
      QUIET_MS,
      async () => (await may()) === "hidden",
      () => {
        throw notFound();
      },
    );
  } catch (error) {
    if (!isUnanswered(error)) throw error;
    const who = await may();
    if (who === "hidden") throw notFound();
    const silent = silentError(
      who === "reader" ? repo.owner + "/" + repo.name : undefined,
      false,
    );
    silent.cause = error;
    throw silent;
  }
}

export { openUnlessSilent, silenceFor, unlessSilent };
