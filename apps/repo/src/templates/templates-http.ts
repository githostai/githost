// The templates aspect's HTTP surface in the Repo DO (templates-routes.ts). The route table's row
// decides who may call; each handler checks the rest.
import { parsePrincipalClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import * as Acts from "../acts/acts.ts";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { parseNamed } from "../lfs/lfs-parse.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import * as TemplatesOps from "./templates-ops.ts";
import { parseHeads } from "./templates-parse.ts";
import { TEMPLATES_ROUTES } from "./templates-routes.ts";
import type * as Templates from "./templates.ts";

/** POST /template/lend's body, or 400. */
function parseLoan(body: Record<string, unknown>): Templates.Loan {
  const everyBranch = body["everyBranch"];
  const caller =
    body["caller"] === null ? null : parsePrincipalClaims(body["caller"]);
  const reader = body["reader"] === null ? null : Acts.parse(body["reader"]);
  const heads = body["heads"] === null ? null : parseHeads(body["heads"]);
  if (
    typeof everyBranch !== "boolean" ||
    caller === undefined ||
    reader === undefined ||
    heads === undefined ||
    // One of them says whom it's for: the caller now, or whoever asked before.
    (caller === null) === (reader === null)
  )
    return Parse.contract(
      "lend takes {everyBranch, caller | reader, heads: [{name, oid}] | null}",
    );
  return { everyBranch, caller, reader, heads };
}

/** POST /template/files's body, or 400. */
function parseFiles(body: Record<string, unknown>): Templates.Files {
  const reader = Acts.parse(body["reader"]);
  return reader === undefined
    ? Parse.contract("files takes {reader, named}")
    : { reader, named: parseNamed(body["named"]) };
}

async function routeTemplates(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(TEMPLATES_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  switch (`${route.method} ${route.path}`) {
    case "POST /template/lend":
      return json(
        await TemplatesOps.lend(access, parseLoan(await readObject(request))),
      );
    case "POST /template/files":
      return json({
        files: await TemplatesOps.files(
          access,
          parseFiles(await readObject(request)),
        ),
      });
    case "POST /template/start":
      return json({ starting: await TemplatesOps.tryAgain(access) });
    case "DELETE /template/start":
      await TemplatesOps.startEmpty(access);
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { routeTemplates };
