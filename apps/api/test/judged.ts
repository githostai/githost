// What auth and repo say to the calls api makes them. api's tests run beside stand-ins, and one that answers any call
// hides a call the real service refuses: it passes here and fails only on githost.ai (githost/githost#1205). So each
// call is held to the callee's own guard and route table: the seal opened as it opens it, and who the route's row lets
// in. One it would refuse, and its stand-in answers with another status, fails the test that made it (judged-setup.ts),
// however api takes the refusal. A test of a caller who's refused passes once its stand-in refuses as the real one does.
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import {
  matchRoute as matchAuth,
  readCaller,
  requireAccepted as requireByAuth,
} from "../../auth/src/route-guard.ts";
import {
  ACCOUNT_ROUTES,
  SERVICE_ROUTES as AUTH_SERVICE_ROUTES,
} from "../../auth/src/routes.ts";
import { requireExportClaims } from "../../repo/src/export/export.ts";
import { matchRoute, requireAccepted } from "../../repo/src/route-guard.ts";
import { OBJECT_ROUTES, SERVICE_ROUTES } from "../../repo/src/routes.ts";
import {
  TEST_PRINCIPAL_PUBLIC_KEYS,
  TEST_SERVICE_PUBLIC_KEYS,
} from "../../../packages/lib/test/fixtures/keys.ts";

/** repo's tables, by what the stand-ins (fakes.ts) call each object. */
const OF_REPO: Readonly<Record<string, typeof SERVICE_ROUTES | undefined>> = {
  "repo-service": SERVICE_ROUTES,
  tenant: OBJECT_ROUTES["TenantDomain"],
  inbox: OBJECT_ROUTES["InboxDomain"],
  repo: OBJECT_ROUTES["RepoDomain"],
  project: OBJECT_ROUTES["ProjectDomain"],
  keys: OBJECT_ROUTES["KeysDomain"],
  "runner-queue": OBJECT_ROUTES["RunnerQueueDomain"],
};
const OF_AUTH = { auth: AUTH_SERVICE_ROUTES, account: ACCOUNT_ROUTES };

const isOfAuth = (to: string): to is keyof typeof OF_AUTH => to in OF_AUTH;

/** One call, as a stand-in is sent it. */
interface Call {
  readonly to: string;
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
}

let wrong: string[] = [];

/** What was wrong with the calls since this was last asked, a line each. */
function takeWrong(): readonly string[] {
  const said = wrong;
  wrong = [];
  return said;
}

/** How `call`'s callee would refuse it at its guard: undefined when it's let in. */
async function refusalOf(call: Call): Promise<HttpError | undefined> {
  const { pathname } = new URL(call.path, "https://callee.local");
  const request = new Request("https://callee.local" + pathname, {
    headers:
      call.authorization === null ? {} : { Authorization: call.authorization },
  });
  const keys = await importIssuerKeys(
    TEST_PRINCIPAL_PUBLIC_KEYS,
    TEST_SERVICE_PUBLIC_KEYS,
  );
  try {
    if (isOfAuth(call.to)) {
      const { route } = matchAuth(OF_AUTH[call.to], call.method, pathname);
      requireByAuth(route, await readCaller(request, route, keys));
      return undefined;
    }
    const routes = OF_REPO[call.to];
    if (routes === undefined) return undefined;
    const opened = () => getAuthClaims(request, { keys, self: "repo" });
    // RepoService reads an export's claims itself (export-service.ts), outside its table.
    if (call.to === "repo-service" && pathname.startsWith("/export/")) {
      requireExportClaims(await opened());
      return undefined;
    }
    const { route } = matchRoute(routes, call.method, pathname);
    requireAccepted(route, await opened());
    return undefined;
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
}

/** Note `call` where its callee refuses it and its stand-in answered with another status. */
function held(
  call: Call,
  refusal: HttpError | undefined,
  status: number,
): void {
  if (refusal === undefined || refusal.status === status) return;
  // Signed out, a repository that isn't public is Not Found, as one that isn't there (repo-domain.ts).
  if (call.to === "repo" && call.authorization === null && status === 404)
    return;
  wrong.push(
    `${call.to} refuses ${call.method} ${call.path}: ${String(refusal.status)} ${refusal.message} (its stand-in says ${String(status)})`,
  );
}

export { held, refusalOf, takeWrong };
