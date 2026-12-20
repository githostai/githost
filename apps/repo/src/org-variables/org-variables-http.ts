// The org-variables aspect's HTTP, inside an organization's keys object for Actions (KeysDomain): each
// body read with care, and one operation a route (org-variables-ops.ts). Who is asking
// is checked before: each route's `accepts`, and that auth's claim is for this organization
// (codespaces-http.ts requireScope).
import { HttpError } from "@githost/lib/http-error";
import { idsOf, pageOf, visibilityOf } from "../codespaces/codespaces-http.ts";
import type { Matched } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import type * as OrgVariables from "./org-variables.ts";
import * as OrgVariablesOps from "./org-variables-ops.ts";

const json = (body: unknown): Response => Response.json(body);
const empty = (status: number): Response => new Response(null, { status });
const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

function textOf(raw: unknown, what: string): string | undefined {
  if (raw === undefined || typeof raw === "string") return raw;
  return invalid(what + " must be a string");
}

const writeOf = (body: Record<string, unknown>): OrgVariables.Write => ({
  name: textOf(body["name"], "name"),
  value: textOf(body["value"], "value"),
  visibility: visibilityOf(body["visibility"]),
  selected:
    body["selected"] === undefined
      ? undefined
      : idsOf(body["selected"], "selected"),
});

function runOf(body: Record<string, unknown>): OrgVariables.RunQuery {
  const { repoId, private: isPrivate, except, room } = body;
  if (
    typeof repoId !== "number" ||
    typeof isPrivate !== "boolean" ||
    typeof room !== "number" ||
    !Array.isArray(except) ||
    !except.every((n) => typeof n === "string")
  )
    return invalid("{repoId, private, except, room} are required");
  return { repoId, private: isPrivate, except, room };
}

async function answer(
  context: OrgVariablesOps.Context,
  request: Request,
  url: URL,
  { route, params }: Matched,
): Promise<Response> {
  const name = params["name"] ?? "";
  const repoId = Number(params["repoId"]);
  switch (route.method + " " + route.path.replace(/\(.*?\)/g, "")) {
    case "POST /org-variables/run":
      return json(
        OrgVariablesOps.forRun(context, runOf(await readObject(request))),
      );
    case "GET /org-variables/variables": {
      const { limit, offset } = pageOf(url);
      return json(OrgVariablesOps.list(context, limit, offset));
    }
    case "POST /org-variables/variables":
      OrgVariablesOps.create(
        context,
        writeOf(await readObject(request)),
        Date.now(),
      );
      return empty(201);
    case "GET /org-variables/variables/:name":
      return json(OrgVariablesOps.get(context, name));
    case "PATCH /org-variables/variables/:name":
      OrgVariablesOps.update(
        context,
        name,
        writeOf(await readObject(request)),
        Date.now(),
      );
      return empty(204);
    case "DELETE /org-variables/variables/:name":
      OrgVariablesOps.remove(context, name);
      return empty(204);
    case "GET /org-variables/variables/:name/repositories": {
      const { limit, offset } = pageOf(url);
      return json(OrgVariablesOps.listSelected(context, name, limit, offset));
    }
    case "PUT /org-variables/variables/:name/repositories":
      OrgVariablesOps.setSelected(
        context,
        name,
        idsOf((await readObject(request))["repoIds"], "repoIds"),
      );
      return empty(204);
    case "PUT /org-variables/variables/:name/repositories/:repoId":
      OrgVariablesOps.addSelected(context, name, repoId);
      return empty(204);
    case "DELETE /org-variables/variables/:name/repositories/:repoId":
      OrgVariablesOps.removeSelected(context, name, repoId);
      return empty(204);
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { answer };
