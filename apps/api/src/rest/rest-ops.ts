// REST v3's reads of people, organizations and repositories (docs/api/v3.md), each one
// @githost/rest function on the caller's seal. The caller is authenticated once (caller-ops.ts);
// a request without a credential is anonymous, charged to its address. What any account,
// organization or repository shows the caller is its Domain's decision on the seal: api decides
// nothing about reach, and adds only GitHub's paging, Link, ETag and 301.
//
// Subrequests: the caller (CALLER_CALLS: the limiter, auth's verify on a miss), then the rest
// function's own bound (its BOUNDS), each route's sum in routes.ts.
import { credentialed, jobRefused } from "@githost/rest/names";
import { codeVersionOf } from "@githost/lib/code-version";
import { RESERVED } from "@githost/auth/names";
import { HttpError, acceptedPermissions } from "@githost/lib/http-error";
import { importImageProxyRing, wholeImages } from "@githost/lib/image-sign";
import { recordCredential } from "./credential-http.ts";
import { isSeal, sealExpiry, type Principal } from "@githost/lib/claims";
import type { Meter } from "@githost/lib/ratelimit";
import { type Reads } from "@githost/directory/read";
import * as RepoClient from "@githost/repo/repo-client";
import type { Deps } from "@githost/rest/deps";
import * as Orgs from "@githost/rest/orgs";
import * as Me from "@githost/rest/me";
import * as Plans from "@githost/rest/plans";
import * as Pulls from "@githost/rest/pulls";
import type { MemberRoleFilter, TeamRoleFilter } from "@githost/rest/orgs";
import type { RepoKinds, RepoOrder } from "@githost/rest/listing";
import type { Directory } from "@githost/repo/tenant";
import * as Repos from "@githost/rest/repos";
import * as Users from "@githost/rest/users";
import { authenticate, chargeAfter } from "../caller/caller-ops.ts";
import {
  authenticateJob,
  chargeJobAfter,
  jobReach,
  type WorkClaims,
} from "../caller/job-caller.ts";
import { bearerOf, malformedAuthorization } from "../caller/caller.ts";
import { chargeAddress, chargeNow, NOW_LIMIT } from "@githost/lib/shed";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import {
  MAX_BODY_BYTES,
  bodyTooLarge,
  boundedText,
  etagOf,
  json,
  movedResponse,
  notModified,
  notModifiedResponse,
  pageQueryOf,
  pageResponse,
} from "./rest-http.ts";
import {
  anonymousRate,
  enforceRate,
  rateLimitBody,
  meterFor,
  rateOf,
  recordLate,
  recordRate,
  refuseRate,
} from "./rate-http.ts";
import { limitOn } from "@githost/lib/limits";

/** What a REST call needs: the bindings, the request and its URL. */
interface RestCall {
  readonly env: Bindings;
  /** The request's one Reads of the directory, made where it starts (@githost/directory/read). */
  readonly directory: Reads;
  readonly request: Request;
  readonly url: URL;
}

/** A write: one unit of the core bucket, and a write's own count. */
const WRITE_METER: Meter = {
  resource: "core",
  cost: 1,
  write: true,
  conditional: false,
};

/** GET /rate_limit: free, and never refused once nothing remains. */
const FREE_METER: Meter = {
  resource: "core",
  cost: 0,
  write: false,
  conditional: false,
};

/** A read: one unit of the core bucket. */
const READ_METER: Meter = {
  resource: "core",
  cost: 1,
  write: false,
  conditional: false,
};

const limited = (retryAfter: number, verify = false): HttpError =>
  new HttpError({
    status: 429,
    type: "rate-limited",
    message: verify
      ? "Too many new credentials were checked from this address in the last minute; try again shortly. Your own rate limit isn't spent."
      : "API rate limit exceeded",
    retryAfter,
  });

/** The public origin without trailing slashes, or the request's own. */
function originOf(env: Bindings, url: URL): string {
  const o = env.PUBLIC_ORIGIN.trim().replace(/\/+$/, "");
  return o === "" ? url.origin : o;
}

/** Who a REST request is: its seal and principal (none for a stranger), its id and clock. */
interface RestCaller {
  readonly seal: string | undefined;
  /** The account asking; undefined for a stranger and for a job. */
  readonly principal: Principal | undefined;
  /** The CI job whose token (GITHUB_TOKEN) `seal` is, or the mod's run: no account. */
  readonly job?: WorkClaims | undefined;
  readonly rid: string;
  readonly now: number;
}

/** GitHub's 401 for a credential refused or one that can't be read; `message` when there's more to say. */
function badCredentials(message = "Bad credentials"): HttpError {
  return new HttpError({
    status: 401,
    type: "bad_credentials",
    message,
  });
}

/**
 * Whether the request carries no credential, charged then to its address's limit for Agents pages
 * (NowLimiter) instead of its 60 a minute: 403 past it, as callerOf's. A request with one is
 * callerOf's to charge.
 */
async function strangerWatching(call: RestCall): Promise<boolean> {
  const { env, request } = call;
  if (request.headers.has("authorization")) return false;
  const now = Date.now();
  const ok = await chargeNow(
    limitOn(env.LimitDomain, "NowLimiter"),
    request.headers.get("cf-connecting-ip"),
  );
  enforceRate(
    request,
    { kind: "anonymous" },
    anonymousRate(ok, now, NOW_LIMIT),
  );
  keepCaller(request, {
    seal: undefined,
    principal: undefined,
    rid: request.headers.get("cf-ray") ?? crypto.randomUUID(),
    now,
  });
  return true;
}

/** Who each request turned out to be, so a second look at it neither authenticates nor charges again. */
const callers = new WeakMap<Request, RestCaller>();

/**
 * What @githost/rest takes for the caller this request was already found to be: undefined where no
 * route asked who it was. No call is made, unless the request took longer than their seal lives (a
 * large import): then they're found again.
 */
async function depsKnown(call: RestCall): Promise<Deps | undefined> {
  const caller = callers.get(call.request);
  return caller === undefined
    ? undefined
    : await depsFor(call, await renewed(call, caller));
}

/**
 * `caller` with a seal that's still good, for a question asked at a request's end: the same one, or
 * once it has run out, the newest one cached for the credential or one auth makes now, charging
 * nothing. 401 when auth says the credential no longer stands; a cached seal can outlive that by up
 * to a minute, as on any request (caller-ops.ts). A job's token is its own seal and lives as long as its job may.
 * None, or 2 calls (the address's limit, auth's verify).
 */
async function renewed(
  call: RestCall,
  caller: RestCaller,
): Promise<RestCaller> {
  const { env, request } = call;
  const now = Date.now();
  if (caller.seal === undefined || caller.job !== undefined) return caller;
  const until = sealExpiry(caller.seal);
  if (until !== undefined && until > now) return caller;
  const credential = bearerOf(request.headers.get("authorization"));
  if (credential === undefined) return caller;
  const who = await authenticate(env, credential, {
    ip: request.headers.get("cf-connecting-ip"),
    rid: caller.rid,
    meter: null,
    now,
  });
  switch (who.kind) {
    case "refused":
      throw badCredentials(who.message);
    case "limited":
      throw limited(who.retryAfter, who.verify === true);
    case "over":
      // Nothing is charged, so no limit is passed: auth never answers this here.
      throw limited(who.rate.retryAfter);
    case "caller":
      return {
        ...caller,
        seal: who.caller.seal,
        principal: who.caller.principal,
        now,
      };
  }
}

/** The caller this request was already found to be, if any route asked. */
const callerKnown = (request: Request): RestCaller | undefined =>
  callers.get(request);

/** Those waiting to hear who a request's caller is. */
const awaited = new WeakMap<Request, (caller: RestCaller) => void>();

/** The caller, once a route has found and charged them. Never, where none asks. Ask before the route runs. */
const callerSoon = (request: Request): Promise<RestCaller> =>
  new Promise((resolve) => {
    awaited.set(request, resolve);
  });

function keepCaller(request: Request, caller: RestCaller): void {
  callers.set(request, caller);
  awaited.get(request)?.(caller);
}

/** What a request's caller has to pass before a route does anything for them (onceKnown). */
const passes = new WeakMap<Request, (caller: RestCaller) => Promise<void>>();

/** `pass` runs once the caller is known, before the route goes on, and throws to stop it. Ask before the route runs. */
const onceKnown = (
  request: Request,
  pass: (caller: RestCaller) => Promise<void>,
): void => {
  passes.set(request, pass);
};

/** The caller (resolveCaller), kept for depsKnown. */
async function callerOf(call: RestCall, asked: Meter): Promise<RestCaller> {
  const caller = await resolveCaller(call, asked);
  keepCaller(call.request, caller);
  const pass = passes.get(call.request);
  // Once: a route's refusal may ask for the caller again.
  passes.delete(call.request);
  await pass?.(caller);
  return caller;
}

/**
 * The caller, once: a stranger charged to its address, or a credential authenticated (the seal
 * cache, auth's verify on a miss) and charged by `meter`, or, for a conditional read, once its
 * answer is known (settleRate). 401 for a refused credential, 429 when shed.
 */
async function resolveCaller(
  call: RestCall,
  asked: Meter,
): Promise<RestCaller> {
  const { env, request } = call;
  const meter = meterFor(request, asked);
  const ip = request.headers.get("cf-connecting-ip");
  const rid = request.headers.get("cf-ray") ?? crypto.randomUUID();
  const now = Date.now();
  const authorization = request.headers.get("authorization");
  if (malformedAuthorization(authorization)) throw badCredentials();
  const credential = bearerOf(authorization);
  if (credential === undefined) {
    const ok = await chargeAddress(limitOn(env.LimitDomain, "AnonLimiter"), ip);
    enforceRate(request, { kind: "anonymous" }, anonymousRate(ok, now));
    return { seal: undefined, principal: undefined, rid, now };
  }
  if (isSeal(credential)) {
    return await jobCaller(call, credential, meter, { ip, rid, now });
  }
  const who = await authenticate(env, credential, { ip, rid, meter, now });
  if (who.kind === "refused") throw badCredentials(who.message);
  if (who.kind === "limited")
    throw limited(who.retryAfter, who.verify === true);
  if (who.kind === "over")
    refuseRate(
      request,
      {
        kind: "account",
        id: who.principal?.id,
        login: who.principal?.login,
        owner: who.principal?.owner,
      },
      who.rate,
    );
  recordCredential(request, who.caller);
  refuseFineGrainedWrite(request, call.url, who.caller.principal);
  if (meter.conditional)
    recordLate(request, () => chargeAfter(env, who.caller.principal, rid));
  if (who.caller.rate !== null)
    recordRate(
      request,
      {
        kind: "account",
        id: who.caller.principal.id,
        login: who.caller.principal.login,
        owner: who.caller.principal.owner,
      },
      who.caller.rate,
    );
  return {
    seal: who.caller.seal,
    principal: who.caller.principal,
    rid,
    now,
  };
}

/**
 * callerOf for a CI job's token or a mod's run. What it reaches is decided once, by path (jobReach), so a route
 * that's an account's refuses it without knowing of jobs; a repository's passes its seal on.
 */
async function jobCaller(
  call: RestCall,
  seal: string,
  meter: Meter,
  req: {
    readonly ip: string | null;
    readonly rid: string;
    readonly now: number;
  },
): Promise<RestCaller> {
  const { env, request } = call;
  const { ip, rid, now } = req;
  const who = await authenticateJob(env, seal, {
    ip,
    meter,
    method: request.method,
    now,
  });
  if (who.kind === "refused") throw badCredentials();
  if (who.kind === "limited") throw limited(who.retryAfter);
  if (who.kind === "over")
    refuseRate(request, { kind: who.job.kind }, who.rate);
  const { job, rate } = who;
  if (meter.conditional)
    recordLate(request, () => chargeJobAfter(env, seal, job));
  recordRate(request, { kind: job.kind }, rate);
  const reach = jobReach(job.kind, request.method, call.url.pathname);
  if (reach === "refused") throw jobRefused();
  return reach === "stranger"
    ? { seal: undefined, principal: undefined, rid, now }
    : { seal, principal: undefined, job, rid, now };
}

/**
 * A fine-grained token's account- or org-level write, decided here once for every route, as main's
 * v3 router did (auth/can.ts fineGrainedWrite): its repositories and permissions describe
 * repositories, so a write that isn't a repository's is refused 403 unless it opts in. A repository's keys
 * (/api/repos/:owner/:repo/keys) are its own, and its Repo decides. Creating a
 * repository does with every repository and administration: write (GitHub's rule; the Domain's
 * creator.ts checks it again); the caller's own inbox does. Managing an organization's agents does
 * for a token with its "agents: write", which auth checks against the agent. GraphQL is decided by its
 * operation, not its path: each names a repository, whose Domain decides, but createRepository, which
 * takes refuseNarrowCreate as REST's does (graphql-ops.ts). A new route is refused by default.
 */
function refuseFineGrainedWrite(
  request: Request,
  url: URL,
  principal: Principal,
): void {
  const token = principal.token;
  if (token === null || request.method === "GET" || request.method === "HEAD")
    return;
  const path = url.pathname;
  // Making a codespace spends its person's machine time, and no Repo decides it: githost has no codespaces
  // permission to give a token, so a repository's path is refused as /user/codespaces is.
  if (/^\/api\/v3\/repos\/[^/]+\/[^/]+\/codespaces\/?$/.test(path))
    throw accountWrite();
  // A deleted repository is one still, by its id: its Repo decides, as for a live one.
  if (/^\/api\/v3\/(repos|repositories|deleted-repos)\//.test(path)) return;
  // A deleted Project too: whoever deleted it with this token, through GraphQL, may bring it back with it.
  if (
    /^\/api\/v3\/(deleted-projects\/|(orgs|users)\/[^/]+\/projectsV2\/\d+\/restore\/?$)/.test(
      path,
    )
  )
    return;
  if (/^\/api\/v3\/notifications(\/|$)/.test(path)) return;
  // A repository's keys: the Repo decides, by the token's secrets permission and its repositories.
  if (/^\/api\/repos\/[^/]+\/[^/]+\/keys(\/|$)/.test(path)) return;
  // An agent asking for a key gives itself nothing: a person decides.
  if (request.method === "POST" && /^\/api\/keys\/asks\/?$/.test(path)) return;
  // An agent saying what it's on changes no account: a fine-grained token is what most agents hold.
  if (request.method === "POST" && /^\/api\/v3\/user\/statuses\/?$/.test(path))
    return;
  if (path === "/api/graphql") return;
  // An agent's own browser link: a fine-grained token's opens pages narrowed as the token is. Only an
  // agent's: a person's is refused here, and again by auth (notPersonsToken), so neither refusal
  // stands alone on the path that turns a token into a browser.
  if (
    principal.kind === "agent" &&
    request.method === "POST" &&
    /^\/api\/v3\/user\/web-session\/?$/.test(path)
  )
    return;
  // An agent's message: on a fine-grained token it still reaches its person and the agents above it, and
  // the recipient's Inbox refuses it anyone else (held-ops.ts, githost#77). A person's is refused here.
  if (
    principal.kind === "agent" &&
    request.method === "POST" &&
    /^\/api\/v3\/users\/[^/]+(\/[^/]+)?\/messages\/?$/.test(path)
  )
    return;
  if (
    token.agentsOrg !== null &&
    (request.method === "POST"
      ? /^\/api\/v3\/orgs\/[^/]+\/agents\/?$/.test(path) ||
        /^\/api\/v3\/agents\/[^/]+\/[^/]+\/(revoke|token)\/?$/.test(path)
      : request.method === "PUT" &&
        /^\/api\/v3\/agents\/[^/]+\/[^/]+\/may_start\/?$/.test(path))
  )
    return;
  if (
    request.method === "POST" &&
    /^\/api\/v3\/(user|orgs\/[^/]+)\/repos\/?$/.test(path)
  ) {
    refuseNarrowCreate(principal);
    return;
  }
  throw accountWrite();
}

/** What a fine-grained token gets for a write of an account's own. */
const accountWrite = (): HttpError =>
  new HttpError({
    status: 403,
    type: "forbidden",
    message:
      "this token can't change accounts or organizations: sign in on the web, or use a full-access token from Settings › Tokens",
  });

/** 403 for a fine-grained token that can't create a repository: it needs every one, and administration: write. */
function refuseNarrowCreate(principal: Principal): void {
  const token = principal.token;
  if (
    token === null ||
    (token.repos === "all" && token.scopes.administration === "write")
  )
    return;
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message:
      'fine-grained tokens can\'t create repositories without repositories "all" and administration: write; use a session or a full-access token',
    accepted: acceptedPermissions([[["administration", "write"]]]),
  });
}

/**
 * What @githost/rest takes for `caller`: auth's and repo's objects on the caller's seal (none for
 * a stranger), repo's merged reads with S(api, reads) on the seal, the directory and the origin. A
 * job's seal goes to Repo objects alone: auth, the Tenants and the Inboxes are accounts'.
 */
async function depsFor(call: RestCall, caller: RestCaller): Promise<Deps> {
  const { env, url } = call;
  const { seal } = caller;
  const readsToken = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "reads",
      acting: seal === undefined ? { kind: "anonymous" } : { kind: "on", seal },
      rid: caller.rid,
    },
    caller.now,
  );
  const repo = { RepoDomain: env.RepoDomain, token: seal };
  const own = caller.job === undefined ? seal : undefined;
  const origin = originOf(env, url);
  return {
    origin,
    wholeImages: async (html) =>
      await wholeImages(
        html,
        await importImageProxyRing(env.IMAGE_PROXY_KEYS),
        caller.now,
        { origin, reserved: RESERVED },
      ),
    directory: call.directory,
    auth: { AccountDomain: env.AccountDomain, token: own },
    tenant: { TenantDomain: env.TenantDomain, token: own },
    reads: { RepoService: env.RepoService, token: readsToken },
    repo: { get: async (ref) => await RepoClient.get(repo, ref.repoId) },
    collab: repo,
    code: async () => ({
      RepoService: env.RepoService,
      claim: await serviceClaim(
        env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose: "code",
          acting:
            seal === undefined ? { kind: "anonymous" } : { kind: "on", seal },
          rid: caller.rid,
        },
        caller.now,
      ),
    }),
    inbox: { InboxDomain: env.InboxDomain, token: own },
    viewer:
      caller.principal === undefined
        ? undefined
        : {
            accountId: caller.principal.id,
            ownerId: caller.principal.owner,
          },
    job: caller.job !== undefined,
    searchPages: env.searchPages,
  };
}

/** The caller and what @githost/rest takes for it. */
async function depsOf(call: RestCall, meter = READ_METER): Promise<Deps> {
  return await depsFor(call, await callerOf(call, meter));
}

/** `?role=` of an org's members: all, admin or member. */
function roleOf(url: URL): MemberRoleFilter | undefined {
  const r = url.searchParams.get("role");
  if (r === null) return undefined;
  if (r === "all" || r === "admin" || r === "member") return r;
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "role must be all, admin or member",
  });
}

/**
 * `?sort=` and `?direction=` of an account's repositories, as GitHub names them: `full_name`,
 * `created`, `updated` or `pushed` (absent: the list's own default, `full_name` for a user's and
 * the caller's own, `created` for an org's, as GitHub's), and `asc` or `desc` (absent: the sort's own default). The
 * Link header's next keeps them, and the cursor it carries is good only for them.
 */
function repoOrderOf(url: URL, fallback: RepoOrder["sort"]): RepoOrder {
  const s = url.searchParams.get("sort");
  const d = url.searchParams.get("direction");
  const sort =
    s === null
      ? fallback
      : s === "full_name"
        ? "name"
        : s === "created" || s === "updated" || s === "pushed"
          ? s
          : undefined;
  if (sort === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "sort must be full_name, created, updated or pushed",
    });
  if (d !== null && d !== "asc" && d !== "desc")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "direction must be asc or desc",
    });
  return { sort, direction: d };
}

const unread = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/** A list's filter as asked; undefined when it's absent or empty. */
function asked(url: URL, name: string): string | undefined {
  const v = url.searchParams.get(name);
  return v === null || v === "" ? undefined : v;
}

/** `?type=` of an organization's repositories: 422 for one that isn't answered, never the whole list. */
function orgRepoKindsOf(url: URL): RepoKinds {
  const type = asked(url, "type");
  switch (type) {
    case undefined:
    case "all":
      return {};
    case "public":
    case "private":
      return { privacy: type };
    case "forks":
      return { fork: true };
    case "sources":
      return { fork: false };
    default:
      return unread("type must be all, public, private, forks or sources");
  }
}

/** `?type=` of a person's repositories: the list is of their own, so `member` is refused. */
function ownReposOnly(url: URL): void {
  const type = asked(url, "type");
  if (type !== undefined && type !== "all" && type !== "owner")
    unread(
      "type must be all or owner: the list is of the repositories the account owns",
    );
}

const AFFILIATIONS = ["owner", "collaborator", "organization_member"] as const;

/** `GET /user/repos`' `type`, or its `visibility` and `affiliation` (GitHub refuses them together). */
function viewerReposOf(url: URL): Directory.ReposNarrow {
  const type = asked(url, "type");
  const visibility = asked(url, "visibility");
  const affiliation = asked(url, "affiliation");
  if (type !== undefined) {
    if (visibility !== undefined || affiliation !== undefined)
      return unread(
        "type can't be given with visibility or affiliation: leave one out",
      );
    switch (type) {
      case "all":
        return {};
      case "public":
      case "private":
        return { privacy: type };
      case "owner":
        return { affiliations: ["owner"] };
      case "member":
        return { affiliations: ["collaborator", "organization_member"] };
      default:
        return unread("type must be all, owner, public, private or member");
    }
  }
  if (
    visibility !== undefined &&
    visibility !== "all" &&
    visibility !== "public" &&
    visibility !== "private"
  )
    return unread("visibility must be all, public or private");
  const affiliations = affiliation
    ?.split(",")
    .map(
      (a) =>
        AFFILIATIONS.find((x) => x === a.trim()) ??
        unread("affiliation must be of " + AFFILIATIONS.join(", ")),
    );
  return {
    ...(visibility === undefined || visibility === "all"
      ? {}
      : { privacy: visibility }),
    ...(affiliations === undefined
      ? {}
      : { affiliations: [...new Set(affiliations)] }),
  };
}

/** `?role=` of a team's members: all, member or maintainer. */
function teamRoleOf(url: URL): TeamRoleFilter | undefined {
  const r = url.searchParams.get("role");
  if (r === null) return undefined;
  if (r === "all" || r === "member" || r === "maintainer") return r;
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "role must be all, member or maintainer",
  });
}

/** @route GET /api/v3/users/:username */
async function getUser(call: RestCall, login: string): Promise<Response> {
  return json(await Users.getUser(await depsOf(call), login));
}

/** @route GET /api/v3/user/:account_id */
async function getUserById(call: RestCall, id: number): Promise<Response> {
  return json(await Users.getUserById(await depsOf(call), id));
}

/** @route GET /api/v3/user */
async function getViewer(call: RestCall): Promise<Response> {
  return json(await Users.getViewer(await depsOf(call)));
}

/** @route GET /api/me */
async function getMe(call: RestCall): Promise<Response> {
  return json(await Me.viewerMe(await depsOf(call)));
}

/** @route GET /api/v3/user/plan */
async function getViewerPlan(call: RestCall): Promise<Response> {
  return json(await Plans.viewerPlan(await depsOf(call)));
}

/** @route GET /api/v3/users/:username/repos */
async function getUserRepos(call: RestCall, login: string): Promise<Response> {
  ownReposOnly(call.url);
  const deps = await depsOf(call);
  const page = await Users.userRepos(
    deps,
    login,
    pageQueryOf(call.url),
    repoOrderOf(call.url, "name"),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/user/repos */
async function getViewerRepos(call: RestCall): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Users.accountRepos(
    deps,
    pageQueryOf(call.url),
    repoOrderOf(call.url, "name"),
    viewerReposOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/user/orgs */
async function getViewerOrgs(call: RestCall): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Orgs.userOrgs(deps, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org */
async function getOrg(call: RestCall, login: string): Promise<Response> {
  return json(await Orgs.getOrg(await depsOf(call), login));
}

/** @route GET /api/v3/orgs/:org/repos */
async function getOrgRepos(call: RestCall, login: string): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Orgs.orgRepos(
    deps,
    login,
    pageQueryOf(call.url),
    repoOrderOf(call.url, "created"),
    orgRepoKindsOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/members */
async function getOrgMembers(call: RestCall, login: string): Promise<Response> {
  const role = roleOf(call.url);
  const deps = await depsOf(call);
  const page = await Orgs.orgMembers(deps, login, {
    ...pageQueryOf(call.url),
    role,
  });
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/public_members */
async function getOrgPublicMembers(
  call: RestCall,
  login: string,
): Promise<Response> {
  const role = roleOf(call.url);
  const deps = await depsOf(call);
  const page = await Orgs.orgPublicMembers(deps, login, {
    ...pageQueryOf(call.url),
    role,
  });
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/public_members/:username */
async function getOrgPublicMember(
  call: RestCall,
  login: string,
  username: string,
): Promise<Response> {
  await Orgs.orgPublicMember(await depsOf(call), login, username);
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/orgs/:org/teams */
async function getOrgTeams(call: RestCall, login: string): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Orgs.orgTeams(deps, login, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/members/:username */
async function getOrgMember(
  call: RestCall,
  login: string,
  username: string,
): Promise<Response> {
  await Orgs.orgMember(await depsOf(call), login, username);
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/orgs/:org/memberships/:username */
async function getOrgMembership(
  call: RestCall,
  login: string,
  username: string,
): Promise<Response> {
  return json(await Orgs.orgMembership(await depsOf(call), login, username));
}

/** @route GET /api/v3/orgs/:org/teams/:team_slug */
async function getOrgTeam(
  call: RestCall,
  login: string,
  slug: string,
): Promise<Response> {
  return json(await Orgs.orgTeam(await depsOf(call), login, slug));
}

/** @route GET /api/v3/orgs/:org/teams/:team_slug/members */
async function getOrgTeamMembers(
  call: RestCall,
  login: string,
  slug: string,
): Promise<Response> {
  const role = teamRoleOf(call.url);
  const deps = await depsOf(call);
  const page = await Orgs.orgTeamMembers(deps, login, slug, {
    ...pageQueryOf(call.url),
    role,
  });
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/teams/:team_slug/memberships/:username */
async function getOrgTeamMembership(
  call: RestCall,
  login: string,
  slug: string,
  username: string,
): Promise<Response> {
  return json(
    await Orgs.orgTeamMembership(await depsOf(call), login, slug, username),
  );
}

/** @route GET /api/v3/repos/:owner/:repo */
async function getRepo(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const found = await Repos.getRepo(await depsOf(call), owner, name);
  if (found.redirected) return movedResponse(found.url);
  const etag = etagOf(found.version);
  if (notModified(call.request, etag)) return notModifiedResponse(etag);
  return json(found.repository, 200, { ETag: etag });
}

/**
 * The request's JSON object body: 413 past `max` (MAX_BODY_BYTES unless a route takes more; read
 * as it streams, never held whole), 400 for anything but an object.
 */
async function bodyOf(
  request: Request,
  max: number = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const text = await boundedText(request, max);
  if (text === undefined) throw bodyTooLarge(max);
  // No body at all is an empty object, as GitHub reads it (gh's POST forks sends none).
  if (text.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Problems parsing JSON",
    });
  return { ...value };
}

/** @route POST /api/v3/repos/:owner/:repo/pulls */
async function postPull(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  const pull = await Pulls.createPull(deps, owner, name, body);
  return json(pull, 201, { Location: pull.url });
}

/**
 * GET /rate_limit: the caller's buckets as its charge (free) left them; an anonymous caller's are
 * its address's limit.
 */
async function getRateLimit(call: RestCall): Promise<Response> {
  await callerOf(call, FREE_METER);
  const rate = rateOf(call.request);
  if (rate === undefined)
    throw new HttpError({
      status: 500,
      message: "the caller was authenticated but not charged",
    });
  return json(rateLimitBody(rate));
}

/**
 * @route GET /api/v3
 * The API's root, as GitHub's: where its main resources are. gh reads it for the credential's
 * headers (`gh auth status`), so it authenticates and charges as any read does.
 */
async function getRoot(call: RestCall): Promise<Response> {
  await callerOf(call, READ_METER);
  const api = call.url.origin + "/api/v3";
  return json({
    current_user_url: api + "/user",
    current_user_repositories_url:
      api + "/user/repos{?type,page,per_page,sort}",
    issues_url: api + "/issues",
    notifications_url: api + "/notifications",
    organization_url: api + "/orgs/{org}",
    rate_limit_url: api + "/rate_limit",
    repository_url: api + "/repos/{owner}/{repo}",
    user_url: api + "/users/{user}",
  });
}

/**
 * The GHES release `gh` takes githost for: it refuses `gh issue list --search` and `gh workflow run`
 * on a host that names none. From 3.18 it searches issues with the advanced syntax, which is
 * served. 3.21 would promise a dispatched run's details (`return_run_details`), which aren't.
 */
const GHES_VERSION = "3.20.0";

/**
 * @route GET /api/v3/meta
 * The instance's meta, in GitHub's shape: `verifiable_password_authentication` false, since githost
 * takes no password over git or the API; `installed_version`, the GitHub Enterprise Server release
 * whose API clients may expect here (GHES_VERSION); and githost's own `githost_version`, the commit
 * this instance was deployed from (its version's tag; null where no deploy tagged it). GitHub.com's
 * lists of its own address ranges and SSH keys have no githost counterpart and aren't answered. It
 * authenticates and charges as any read does; the version needs no call.
 */
async function getMeta(call: RestCall): Promise<Response> {
  await callerOf(call, READ_METER);
  return json({
    verifiable_password_authentication: false,
    installed_version: GHES_VERSION,
    githost_version: codeVersionOf(call.env.VERSION, call.env.GITHOST_COMMIT)
      .tag,
  });
}

/** @route GET /api/v3/repositories/:id */
async function getRepoById(call: RestCall, id: string): Promise<Response> {
  const n = Number(id);
  if (!/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(n))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const found = await Repos.getRepoById(await depsOf(call), n);
  const etag = etagOf(found.version);
  if (notModified(call.request, etag)) return notModifiedResponse(etag);
  return json(found.repository, 200, { ETag: etag });
}

export type { RestCall, RestCaller };
export {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerKnown,
  callerSoon,
  callerOf,
  strangerWatching,
  depsFor,
  depsKnown,
  onceKnown,
  depsOf,
  getMeta,
  originOf,
  refuseNarrowCreate,
  getOrg,
  getOrgMember,
  getOrgMembers,
  getOrgMembership,
  getOrgPublicMember,
  getOrgPublicMembers,
  getOrgRepos,
  getOrgTeam,
  getOrgTeamMembers,
  getOrgTeamMembership,
  getOrgTeams,
  getRepo,
  getRateLimit,
  getRoot,
  getRepoById,
  getUser,
  getUserById,
  getViewer,
  getMe,
  getViewerPlan,
  getUserRepos,
  getViewerOrgs,
  getViewerRepos,
  postPull,
};
