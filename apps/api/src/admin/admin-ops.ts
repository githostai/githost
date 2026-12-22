// An administrator's sign-in links:
// - `POST /api/admin/signin/links {login, hours?, reason?}` → 201 `{login, url, expiresAt}`: a one-time
//   sign-in link for an existing person, replacing any they had;
// - `DELETE /api/admin/signin/links/<login>` → 204: revoke it (404 when they have none).
// Both map onto auth's `/service/signin/links` routes. The caller authenticates once (caller-ops.ts:
// the shed, the seal cache, auth's verify); auth's route takes S(api, admin) acting `for` the
// caller's account id, asks that account whether it's a site administrator, and answers 403 when it
// isn't. api only refuses before asking what can't be an administrator's own full credential: an
// agent, a connector (an OAuth client acting for a person) or a fine-grained token.
//
// Subrequests: the limiter (1, or 2 when a cached seal no longer opens), auth's verify on a cache
// miss (≤1), auth's route (1).
import { recordCredential } from "../rest/credential-http.ts";
import { recordRate, refuseRate } from "../rest/rate-http.ts";
import {
  checkSiteAdmin,
  createSignInLink,
  deleteSignInLink,
} from "@githost/auth/service-client";
import type { SignInLink } from "@githost/auth/service";
import { HttpError } from "@githost/lib/http-error";
import { reasonOf } from "@githost/lib/reason";
import type { Meter } from "@githost/lib/ratelimit";
import { authenticate, type CallerRequest } from "../caller/caller-ops.ts";
import { bearerOf, type Caller } from "../caller/caller.ts";
import { ANON_PERIOD_S, chargeAddress } from "@githost/lib/shed";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Reads } from "@githost/directory/read";
import type { Bindings } from "../cloudflare.ts";
import { limitOn } from "@githost/lib/limits";

/** How long a sign-in link lasts unless the administrator says: a day (auth's default too). */
const LINK_HOURS = 24;
/** The longest: a week. */
const MAX_LINK_HOURS = 7 * 24;
/** The longest login asked for. */
const MAX_LOGIN = 100;

/** What an administrator's call needs: the bindings and the request. */
interface AdminCall {
  readonly env: Bindings;
  /** The request's one Reads of the directory, made where it starts (@githost/directory/read). */
  readonly directory: Reads;
  readonly request: Request;
}

/** Who an administrator's call is: a person on their own full credential. */
interface AdminWho {
  readonly caller: Caller;
  readonly req: CallerRequest;
  /** Why, as the body's `reason` says: what whoever it happens to is told (githost#766). */
  readonly reason: string | undefined;
}

/**
 * What auth's meter charges a verify for an administrator's call: a write counts against the
 * secondary limit on writes, as GitHub's does, and a read (GET, HEAD) doesn't, so an operator
 * watching reclaim's state isn't refused their next write.
 */
const ADMIN_METER: Meter = {
  resource: "core",
  cost: 1,
  write: true,
  conditional: false,
};
const ADMIN_READ_METER: Meter = { ...ADMIN_METER, write: false };
const FREE_METER: Meter = { ...ADMIN_READ_METER, cost: 0 };

const meterOf = (request: Request): Meter =>
  request.method === "GET" || request.method === "HEAD"
    ? ADMIN_READ_METER
    : ADMIN_METER;

const unauthenticated = (): never => {
  throw new HttpError({
    status: 401,
    type: "unauthenticated",
    message: "Requires authentication",
  });
};

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/**
 * `reason` in a body: why an administrator makes a change. Never required, since whoever it happens to is told either
 * way, and hears that no reason was given. 400 where it isn't text.
 */
function reasonOfBody(body: unknown): string | undefined {
  const reason = isRecord(body) ? body["reason"] : undefined;
  if (reason === undefined || reason === null) return undefined;
  return typeof reason === "string"
    ? reasonOf(reason)
    : badRequest("reason must be a string");
}

/** An administrator's request's, from a copy, so the route reads its body itself, and refuses one that doesn't parse. */
async function reasonIn(request: Request): Promise<string | undefined> {
  if (request.body === null || request.bodyUsed) return undefined;
  return reasonOfBody(
    await request
      .clone()
      .json()
      .catch(() => undefined),
  );
}

/**
 * Who is calling, a person on their own full credential: 401 for no credential or a refused one,
 * 429 when shed, 403 for an agent or a fine-grained token.
 */
async function adminCaller(
  call: AdminCall,
  meter: Meter = meterOf(call.request),
): Promise<AdminWho> {
  const { env, request } = call;
  const ip = request.headers.get("cf-connecting-ip");
  const credential = bearerOf(request.headers.get("authorization"));
  if (credential === undefined) {
    // No credential is one that hasn't verified: the address is charged.
    if (!(await chargeAddress(limitOn(env.LimitDomain, "AnonLimiter"), ip)))
      throw new HttpError({
        status: 429,
        type: "rate-limited",
        message: "API rate limit exceeded",
        retryAfter: ANON_PERIOD_S,
      });
    return unauthenticated();
  }
  const req: CallerRequest = {
    ip,
    rid: request.headers.get("cf-ray") ?? crypto.randomUUID(),
    meter,
    now: Date.now(),
  };
  const who = await authenticate(env, credential, req);
  if (who.kind === "refused")
    throw new HttpError({
      status: 401,
      type: "bad_credentials",
      message: who.message,
    });
  if (who.kind === "limited")
    throw new HttpError({
      status: 429,
      type: "rate-limited",
      message: "API rate limit exceeded",
      retryAfter: who.retryAfter,
    });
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
  const { principal } = who.caller;
  if (principal.kind !== "user" || principal.token !== null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Must be a site administrator",
    });
  return { caller: who.caller, req, reason: await reasonIn(request) };
}

/**
 * S(api, admin) for auth, acting for the caller's account.
 */
async function adminAccess(
  env: Bindings,
  caller: { readonly principal: { readonly id: number } },
  req: { readonly rid: string; readonly now: number },
  reason?: string | undefined,
): Promise<{
  readonly AuthService: Bindings["AuthService"];
  readonly token: string;
  readonly reason: string | undefined;
}> {
  return {
    AuthService: env.AuthService,
    reason,
    token: await serviceClaim(
      env.SERVICE_KEYS,
      {
        callee: "auth",
        purpose: "admin",
        acting: { kind: "for", id: caller.principal.id },
        rid: req.rid,
      },
      req.now,
    ),
  };
}

/**
 * S(api, admin) for auth on the caller's own seal, not for their id: only the seal says whether they
 * signed in, which auth asks of what makes someone a way in.
 */
async function adminAccessOn(
  env: Bindings,
  { caller, req, reason }: AdminWho,
): Promise<{
  readonly AuthService: Bindings["AuthService"];
  readonly token: string;
  readonly reason: string | undefined;
}> {
  return {
    AuthService: env.AuthService,
    reason,
    token: await serviceClaim(
      env.SERVICE_KEYS,
      {
        callee: "auth",
        purpose: "admin",
        acting: { kind: "on", seal: caller.seal },
        rid: req.rid,
      },
      req.now,
    ),
  };
}

/**
 * A site administrator's call: who is calling (adminCaller: a person on their own full credential),
 * then auth's word that they are an administrator (GET /service/site-admin: 403 when not). For an
 * administrator's route another Worker serves, which takes api's purpose seal on this check's
 * strength. One auth call, after the caller's own.
 */
async function siteAdmin(call: AdminCall): Promise<AdminWho> {
  const who = await adminCaller(call);
  await checkSiteAdmin(await adminAccess(call.env, who.caller, who.req));
  return who;
}

/**
 * siteAdmin for setting an account's limits: free to an administrator, as GET /rate_limit is, so one
 * whose own requests or writes are used up can still raise them, their own included. Anyone else is
 * charged for it as for any write, and refused once theirs are used up: one more call, on a refusal alone.
 */
async function siteAdminFree(call: AdminCall): Promise<AdminWho> {
  const who = await adminCaller(call, FREE_METER);
  try {
    await checkSiteAdmin(await adminAccess(call.env, who.caller, who.req));
  } catch (refused) {
    await adminCaller(call);
    throw refused;
  }
  return who;
}

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `{login, hours?}`, checked: 400 for anything else. */
async function readLinkBody(
  request: Request,
): Promise<{ readonly login: string; readonly hours: number }> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (!isRecord(v)) return badRequest("body must be a JSON object");
  const login = v["login"];
  if (typeof login !== "string" || login.length > MAX_LOGIN)
    return badRequest("login must be a string");
  const hours = v["hours"];
  if (hours === undefined) return { login, hours: LINK_HOURS };
  if (
    typeof hours !== "number" ||
    !Number.isInteger(hours) ||
    hours < 1 ||
    hours > MAX_LINK_HOURS
  )
    return badRequest(
      "hours must be a whole number from 1 to " + String(MAX_LINK_HOURS),
    );
  return { login, hours };
}

/**
 * @route POST /api/admin/signin/links
 */
async function postSignInLink(call: AdminCall): Promise<Response> {
  const who = await adminCaller(call);
  const body = await readLinkBody(call.request);
  const link: SignInLink = await createSignInLink(
    await adminAccessOn(call.env, who),
    body,
  );
  return new Response(JSON.stringify(link), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * @route DELETE /api/admin/signin/links/:login
 */
async function deleteSignInLinkOf(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller, req, reason } = await adminCaller(call);
  await deleteSignInLink(
    await adminAccess(call.env, caller, req, reason),
    login,
  );
  return new Response(null, { status: 204 });
}

export type { AdminCall, AdminWho };
export {
  adminAccess,
  adminAccessOn,
  adminCaller,
  deleteSignInLinkOf,
  postSignInLink,
  reasonOfBody,
  siteAdmin,
  siteAdminFree,
};
