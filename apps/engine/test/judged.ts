// What githost says to the calls the engine makes it. The engine's tests run beside stand-ins for githost, and one that
// answers any call hides a call the real one refuses: it passes here and fails only on githost.ai (githost/githost#1205).
// So each call is held to api's own route table: the route has to be there and take the claim the engine signed, stated
// to every Worker that opens it. A container's calls go where a runner's credential does, on rows that can't say which
// claims fit: those have to be on api's list of them, each of which api's own suite makes (engine-calls.ts).
//
// A test file whose stand-in calls `held` fails at its end, naming each call that would be refused. A claim goes by what
// it says of itself: each test makes keys of its own.
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { after } from "node:test";
import { RUNNER_ROUTES } from "../../api/src/routes.ts";
import { ENGINE_CALLS } from "../../api/test/fixtures/engine-calls.ts";
import { matchRoute } from "../../repo/src/route-guard.ts";

const wrong = new Set<string>();

after(() => {
  assert.deepEqual([...wrong], [], "calls githost would refuse");
});

/** One field of an object, or undefined. */
const of = (v: unknown, name: string): unknown => Reflect.get(Object(v), name);

/** Why githost would refuse a call with these headers at `path`; undefined where it takes it. */
function refusalOf(
  method: string,
  path: string,
  header: (name: string) => string | null,
): string | undefined {
  const [, payload] = (header("authorization") ?? "").split(".");
  if (payload === undefined) return "carries no claim";
  const claims: unknown = JSON.parse(
    Buffer.from(payload, "base64url").toString(),
  );
  const sub = of(claims, "sub");
  const aud = of(claims, "aud");
  const purpose = of(sub, "purpose");
  if (of(claims, "iss") !== "engine" || !Array.isArray(aud))
    return "carries no claim of the engine's";
  const unstated = (...to: readonly string[]): string | undefined => {
    const left = to.filter((name) => !aud.includes(name));
    return left.length === 0
      ? undefined
      : `its claim isn't stated to ${left.join(", ")}`;
  };
  const { route } = matchRoute(RUNNER_ROUTES, method, path);
  if (of(sub, "kind") === "report")
    return route.accepts.some(({ kind }) => kind === "report")
      ? unstated("api", "repo")
      : "takes no job's report";
  if (
    route.accepts.some(
      (a) =>
        a.kind === "service" &&
        a.iss.includes("engine") &&
        a.purpose === purpose,
    )
  )
    // api opens it and hands it on; an agent's goes to the agent's own account as well (key-ops.ts).
    return unstated("api", "repo", ...(purpose === "key" ? ["auth"] : []));
  const call = ENGINE_CALLS.find(
    (c) => c.route === route.method + " " + route.path,
  );
  if (
    !route.accepts.some(({ kind }) => kind === "raw") ||
    call?.from.some((from) => from === purpose) !== true
  )
    return `isn't a call "${String(purpose)}" makes (api's engine-calls.ts)`;
  // Whose account api asks auth at, and which of that person's codespaces.
  if (!/^[1-9]\d*$/.test(header("x-githost-owner") ?? ""))
    return "names no owner";
  if (
    (purpose === "codespace-machine") !==
    (header("x-githost-codespace") !== null)
  )
    return "names a codespace where its claim isn't for one, or none where it is";
  return unstated("auth");
}

/** Hold one call the engine made to what githost takes. */
function held(
  method: string,
  url: string,
  header: (name: string) => string | null,
): void {
  const { pathname } = new URL(url, "https://githost.example");
  let refusal: string | undefined;
  try {
    refusal = refusalOf(method, pathname, header);
  } catch (error) {
    refusal = String(error);
  }
  if (refusal !== undefined) wrong.add(`${method} ${pathname}: ${refusal}`);
}

/** The headers of a request a stand-in's server was sent, as `held` reads them. */
const headersOf =
  ({ headers }: IncomingMessage) =>
  (name: string): string | null => {
    const value = headers[name];
    return typeof value === "string" ? value : null;
  };

export { headersOf, held };
