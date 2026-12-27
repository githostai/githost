// A request about a repository that doesn't answer (githost#787): a reader is told which one, and anybody else
// what they'd be told of one that isn't there (@githost/rest/silent).
import { failureLine } from "@githost/lib/failure-line";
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
import {
  callerKnown,
  callerSoon,
  onceKnown,
  type RestCaller,
} from "./rest-ops.ts";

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

/**
 * Whether the request, once done, can leave its own caller not knowing of the repository: they delete it, transfer
 * it, or change who's let in, themselves among them. Asked after, who may know would answer for what it did, and a
 * delete that worked would be not found (githost#853). So who may know is settled before.
 */
const endsOwnSight = (method: string, pathname: string): boolean => {
  const [, below] =
    /^\/api\/v3\/repos\/[^/]+\/[^/]+(?:\/(.*?))?\/?$/.exec(pathname) ?? [];
  if (method === "DELETE" && (below === undefined || below === "")) return true;
  if (method === "POST" && below === "transfer") return true;
  return (
    (method === "PUT" || method === "DELETE") &&
    below?.startsWith("collaborators/") === true
  );
};

/** The requests whose caller was found to know of the repository before anything was done for them. */
const knewBefore = new WeakSet<Request>();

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
    if (knewBefore.has(request)) {
      if (!byRepo(error)) return generic;
      const known = silentError(o + "/" + n, wrote);
      known.cause = error;
      return known;
    }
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
    console.error(failureLine("silent: couldn't tell who may know", e));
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
 * once the route has been quiet a while, or before it does anything (endsOwnSight). At most BESIDE_CALLS (routes.ts).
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
  const named = async () =>
    await namedRepo(
      directory,
      decodeURIComponent(owner),
      decodeURIComponent(name),
    );
  const missing = (): never => {
    throw notFound();
  };
  /**
   * Whether somebody signed in may not know of it: true for a name nothing has, asked of the primary before it's
   * said to be none (directory's `found`), so one made a moment ago is found. Undefined where its owner's Tenant
   * doesn't say.
   */
  const hiddenTo = async ({
    principal,
    seal,
  }: RestCaller): Promise<boolean | undefined> => {
    if (principal === undefined) return false;
    const repo = await named();
    if (repo === undefined) return true;
    if (principal.id === repo.ownerId && principal.token === null) return false;
    const may = await silentTo(
      { TenantDomain: env.TenantDomain, token: seal },
      { id: repo.shownAs, ownerId: repo.ownerId },
    );
    return may === "unsure" ? undefined : may === "hidden";
  };
  const before = endsOwnSight(request.method, url.pathname);
  if (before)
    onceKnown(request, async (caller) => {
      if (caller.principal === undefined) return;
      // One that fails says nothing: the repository answers for itself.
      const hidden = await hiddenTo(caller).catch(() => undefined);
      if (hidden === true) missing();
      if (hidden === false) knewBefore.add(request);
    });
  const routed = route();
  // Signed out, or a CI job at a repository that isn't its own, which reads as somebody signed out does.
  let strangers: Promise<boolean | undefined> | undefined;
  const hiddenToThem = ({ job }: RestCaller): Promise<boolean | undefined> =>
    (strangers ??= named().then(
      async (r) =>
        (r === undefined || job?.repoId !== r.id) &&
        (await hiddenToStrangers(reads(env.facts), r)),
    ));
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
  if (before) return await signedOut;
  return await unlessHidden(
    signedOut,
    QUIET_MS,
    async () => await hiddenTo(await soon),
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
