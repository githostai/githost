// auth's service scope (backend-service): the routes that enter no Account of their own, from
// routes.ts SERVICE_ROUTES. The edge is the Account Domain's: match the row, read the caller
// (claims opened with lib, addressed to auth), check it against the row's `accepts`, dispatch by
// route, and answer errors as lib's HttpError bodies. A route whose body isn't ported answers 501.
import { importIssuerKeys } from "@githost/lib/claims";
import { reads, requestReads } from "@githost/directory/d1";
import { HttpError } from "@githost/lib/http-error";
import { readReason } from "@githost/lib/reason";
import { errorResponse } from "./error-response.ts";
import type { Env } from "./cloudflare.ts";
import * as AccountService from "./account/account-service.ts";
import * as AgentsService from "./agents/agents-service.ts";
import * as CredentialService from "./credential/credential-service.ts";
import * as GithubService from "./github/github-service.ts";
import * as JoinService from "./join/join-service.ts";
import * as OAuthService from "./oauth/oauth-service.ts";
import * as RateLimitService from "./ratelimit/ratelimit-service.ts";
import { matchRoute, readCaller, requireAccepted } from "./route-guard.ts";
import * as StuckOps from "./stuck/stuck-ops.ts";
import * as ReleaseService from "./release/release-service.ts";
import * as SignInService from "./signin/signin-service.ts";
import { SERVICE_ROUTES } from "./routes.ts";

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { route, params } = matchRoute(
    SERVICE_ROUTES,
    request.method,
    url.pathname,
  );
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const caller = await readCaller(request, route, keys);
  requireAccepted(route, caller);
  const rid = request.headers.get("X-Request-Id") ?? crypto.randomUUID();
  // The request is a unit of work: one Reads per database for all of it (packages/directory d1.ts).
  const access: SignInService.SignInAccess = {
    env,
    caller,
    rid,
    reason: readReason(request.headers),
    directory: requestReads(env.directory),
    signin: reads(env.signin),
  };
  const param = (name: string): string => params[name] ?? "";
  switch (route.method + " " + route.path) {
    case "POST /service/rate/charge":
      return await RateLimitService.postServiceCharge(env, request, caller);
    case "POST /service/github/page":
      return await GithubService.postPage(env, request, caller);
    case "POST /service/join":
      return await JoinService.postServiceJoin(
        env,
        access.signin,
        request,
        rid,
      );
    case "POST /service/credential/leaked":
      return await CredentialService.postServiceLeaked(env, request, caller);
    case "POST /service/credentials/verify":
      return await CredentialService.postServiceVerify(env, request, caller);
    case "GET /service/oauth/request":
      return await OAuthService.getRequest(access, request);
    case "POST /service/oauth/consent":
      return await OAuthService.postConsent(access, request);
    case "GET /service/connections":
      return await OAuthService.getConnections(access);
    case "DELETE /service/connections/:id":
      return await OAuthService.deleteConnection(access, param("id"));
    case "POST /service/accounts":
      return await AccountService.postAccounts(
        env,
        access.directory,
        access.signin,
        caller,
        request,
        rid,
      );
    case "POST /service/acceptance/agents":
      return await AgentsService.postAcceptanceAgent(
        env,
        access.directory,
        request,
        rid,
      );
    case "GET /service/signin/info":
      return await SignInService.getInfo(access);
    case "GET /service/signin/settings":
      return await SignInService.getSettings(access);
    case "PUT /service/signin/settings":
      return await SignInService.putSettings(access, request);
    case "PUT /service/signin/instance":
      return await SignInService.putInstance(access, request);
    case "POST /service/signin/invites":
      return await SignInService.postInvite(access, request);
    case "DELETE /service/signin/invites/:email":
      return await SignInService.deleteInvite(access, param("email"));
    case "GET /service/site-admin":
      return await SignInService.getSiteAdmin(access);
    case "GET /service/version":
      return await ReleaseService.getVersion(access);
    case "GET /service/stuck":
      return await StuckOps.getStuck(access);
    case "PUT /service/version":
      return await ReleaseService.putVersion(access, request);
    case "POST /service/signin/links":
      return await SignInService.postLink(access, request);
    case "DELETE /service/signin/links/:login":
      return await SignInService.deleteLink(access, param("login"));
    case "GET /service/signin/identities":
      return await SignInService.getIdentities(access);
    case "GET /service/signin/accounts/:login/identities":
      return await SignInService.getIdentitiesOf(access, param("login"));
    case "POST /service/signin/identities/:provider/:subject/keep":
      return await SignInService.postKeep(
        access,
        param("provider"),
        param("subject"),
      );
    case "DELETE /service/signin/identities/:provider/:subject":
      return await SignInService.deleteIdentity(
        access,
        param("provider"),
        param("subject"),
      );
    default:
      throw new HttpError({
        status: 501,
        type: "not-ported",
        message: route.method + " " + route.path + " isn't ported yet",
      });
  }
}

/** The service scope's fetch: errors become responses, and an unread body is drained. */
async function fetchService(request: Request, env: Env): Promise<Response> {
  try {
    return await route(request, env);
  } catch (error) {
    return errorResponse(error);
  } finally {
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
  }
}

export { fetchService };
