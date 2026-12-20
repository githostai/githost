import type { APIRoute } from "astro";
import {
  csvResponse,
  viewExport,
} from "../../../../../../../lib/projects/view-export";

/** GitHub's "Export view data" for a view of a person's Project: the view as a CSV file (lib/projects/view-export.ts). */
export const GET: APIRoute = async ({ params, url, locals, rewrite }) => {
  const route = {
    kind: "users" as const,
    owner: params.user ?? "",
    number: params.n ?? "",
  };
  const file = await viewExport(locals.services, route, params.v ?? "", url);
  return file === undefined ? rewrite("/404") : csvResponse(file);
};
