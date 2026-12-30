// What repo says to the calls auth makes it. auth's tests run beside stand-ins for repo's objects, and a stand-in that
// answers any call hides one the real object refuses: it passes here and fails only on githost.ai (githost/githost#1205).
// So before a stand-in answers, the call is held to two things of repo's own:
//
// - its guard: the seal opened as repo opens it, and the route's row in repo's table;
// - its list of auth's calls (apps/repo/test/fixtures/auth-calls.ts), each of which repo's suite sends to the real
//   object, sealed the same way. The guard can't see that a handler needs a seal for an id, or on somebody's own.
//
// A call that fails either fails the test that made it (judged-setup.ts), however auth takes the refusal: a queue tries
// again and says nothing.
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Route } from "@githost/lib/route-table";
import { matchRoute, requireAccepted } from "../../../repo/src/route-guard.ts";
import {
  AUTH_CALLS,
  namedBy,
  namedIn,
} from "../../../repo/test/fixtures/auth-calls.ts";
import type { Env } from "../../src/cloudflare.ts";

type Opened = Awaited<ReturnType<typeof getAuthClaims>>;
type Claims = NonNullable<Opened>["claims"];

/** One call as the list tells it from another: the object, the route, the purpose and whose name the seal carries. */
const callKey = (
  to: string,
  route: string,
  purpose: string | null,
  sealed: string,
): string => [to, route, purpose ?? "-", sealed].join(" ");

const ANSWERED: ReadonlySet<string> = new Set(
  AUTH_CALLS.map((c) => callKey(c.to, c.route, c.purpose, namedIn(c.sealed))),
);

let wrong: string[] = [];

/** What was wrong with the calls since this was last asked, a line each. */
function takeWrong(): readonly string[] {
  const said = wrong;
  wrong = [];
  return said;
}

/** Whose name a seal carries, as the list says it. */
function namedOn(claims: Claims | undefined): string {
  switch (claims?.kind) {
    case "service": {
      const { acting } = claims;
      if (acting.kind === "for") return namedBy("for", acting.id);
      return acting.kind === "on" &&
        (acting.claims.kind === "user" || acting.claims.kind === "agent")
        ? namedBy("on", acting.claims.id)
        : acting.kind;
    }
    case "user":
    case "agent":
      return namedBy("bare", claims.id);
    default:
      return claims?.kind ?? "none";
  }
}

const keyOf = (to: string, route: Route, opened: Opened): string =>
  callKey(
    to,
    route.method + " " + route.path,
    opened?.claims.kind === "service" ? opened.claims.purpose : null,
    namedOn(opened?.claims),
  );

/** repo's refusal of `request` at `to`, whose table is `routes`; undefined where it lets it in. */
async function refusalOf(
  request: Request,
  to: string,
  routes: readonly Route[],
  env: Env,
): Promise<Response | undefined> {
  const { pathname } = new URL(request.url);
  try {
    const opened = await getAuthClaims(request, {
      keys: await importIssuerKeys(
        env.PRINCIPAL_PUBLIC_KEYS,
        env.SERVICE_PUBLIC_KEYS,
      ),
      self: "repo",
    });
    const { route } = matchRoute(routes, request.method, pathname);
    requireAccepted(route, opened);
    const key = keyOf(to, route, opened);
    if (!ANSWERED.has(key))
      wrong.push(
        `no test has repo's real object answer "${key}": add it to apps/repo/test/fixtures/auth-calls.ts`,
      );
    return undefined;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    wrong.push(
      `repo refuses ${request.method} ${pathname} at ${to}: ${String(error.status)} ${error.message}`,
    );
    return Response.json(
      { type: error.type, message: error.message },
      { status: error.status },
    );
  }
}

export { refusalOf, takeWrong };
