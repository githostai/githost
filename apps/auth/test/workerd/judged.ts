// What repo would refuse of what auth sends it. auth's tests run beside stand-ins for repo's objects, and a
// stand-in that answers any call hides one the real object refuses: it passes here and fails only on githost.ai.
// So each stand-in opens the call's seal as repo does, finds its route in repo's own table and holds it to repo's own
// guard, before it answers anything.
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Route } from "@githost/lib/route-table";
import { matchRoute, requireAccepted } from "../../../repo/src/route-guard.ts";
import type { Env } from "../../src/cloudflare.ts";

/** repo's refusal of `request` at the object whose table is `routes`, or undefined where it lets it in. */
async function refusalOf(
  request: Request,
  routes: readonly Route[],
  env: Env,
): Promise<Response | undefined> {
  try {
    const opened = await getAuthClaims(request, {
      keys: await importIssuerKeys(
        env.PRINCIPAL_PUBLIC_KEYS,
        env.SERVICE_PUBLIC_KEYS,
      ),
      self: "repo",
    });
    const { route } = matchRoute(
      routes,
      request.method,
      new URL(request.url).pathname,
    );
    const c = opened?.claims;
    const sent = (await request.clone().text()).slice(0, 700);
    console.log(
      [
        "CALL",
        route.method + " " + route.path,
        opened?.iss ?? "-",
        c?.kind === "service" ? c.purpose : (c?.kind ?? "none"),
        c?.kind === "service" ? c.acting.kind : "-",
        new URL(request.url).search,
        sent.replace(/\s+/g, " "),
      ].join("\t"),
    );
    requireAccepted(route, opened);
    return undefined;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    console.log(
      `REFUSED\t${request.method} ${new URL(request.url).pathname}\t${String(error.status)}\t${error.message}`,
    );
    return undefined;
  }
}

export { refusalOf };
