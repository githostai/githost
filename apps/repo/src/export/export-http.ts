// The export aspect's routes in RepoDomain, under `/export/` (ASPECT_ROUTES): what RepoService
// forwards for api's export routes, with S(api, export) on the caller's seal (export-service.ts).
//
// - `POST /export` → 201 Manifest, or 202 Preparing: a snapshot started (any open one replaced)
// - `GET /export/:id` → 200 Manifest, or 202 Preparing while its rows are still being counted
// - `DELETE /export/:id` → 204
// - `GET /export/:id/tables/:table?after=` → Page (409 while preparing)
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import type * as Repo from "../repo/repo.ts";
import * as ExportOps from "./export-ops.ts";
import type { Manifest, Preparing } from "./export.ts";

const EXPORT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** A page's `after` as it came, "0" by default: its table says what it may be (ExportOps.page). */
const afterOf = (url: URL): string => url.searchParams.get("after") ?? "0";

/** A manifest 200 (201 for a start), or 202 for an export still preparing. */
const answered = (m: Manifest | Preparing, ready = 200): Response =>
  json(m, "preparing" in m ? 202 : ready);

async function routeExport(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { method, url } = routing.request;
  const [id, rest] = nextPathSegment(routing.path);
  if (id === undefined || id === "") {
    if (method !== "POST") return notFound();
    return answered(await ExportOps.start(access), 201);
  }
  if (!EXPORT_ID.test(id)) return notFound();
  if (isPathEnd(rest)) {
    if (method === "GET") return answered(await ExportOps.manifest(access, id));
    if (method === "DELETE") {
      await ExportOps.drop(access, id);
      return new Response(null, { status: 204 });
    }
    return notFound();
  }
  const [what, afterWhat] = nextPathSegment(rest);
  const [table, end] = nextPathSegment(afterWhat);
  if (
    what === "tables" &&
    table !== undefined &&
    table !== "" &&
    isPathEnd(end) &&
    method === "GET"
  )
    return json(await ExportOps.page(access, id, table, afterOf(new URL(url))));
  return notFound();
}

export { EXPORT_ID, afterOf, routeExport };
