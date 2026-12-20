import type { APIRoute } from "astro";
import {
  csvResponse,
  viewExport,
} from "../../../../../../../lib/projects/view-export";

/** GitHub's "Export view data" for a view of an organization's Project: the view as a CSV file (lib/projects/view-export.ts). */
export const GET: APIRoute = async ({ params, url, locals, rewrite }) => {
  const route = {
    kind: "orgs" as const,
    owner: params.org ?? "",
    number: params.n ?? "",
  };
  const file = await viewExport(locals.services, route, params.v ?? "", url);
  return file === undefined ? rewrite("/404") : csvResponse(file);
};
