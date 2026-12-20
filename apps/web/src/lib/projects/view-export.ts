// GitHub's "Export view data": a view's items as a CSV file, as the view shows them (its filter, sort,
// slice and visible fields, the address's unsaved changes included), Title first and its address beside
// it, each other field as the table says it. One read of the Project (GET /views/:n/export), whatever
// the items: the Project's object holds them, so no request grows with the Project.

import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import type { Grid } from "@githost/repo/projects";
import { csvOf, fileName } from "./view-csv";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { viewHref } from "./view-href";

/** A file to send: its name and its text. */
export interface ViewExport {
  readonly name: string;
  readonly csv: string;
}

/**
 * The view at `url` (`…/views/<v>/export?<the view's overrides>`) as a CSV file; undefined when the
 * route names no Project or view the reader can see.
 */
export async function viewExport(
  s: Services,
  route: ProjectRoute,
  viewNumber: string,
  url: URL,
): Promise<ViewExport | undefined> {
  if (!/^[1-9]\d{0,9}$/.test(viewNumber)) return undefined;
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const href = viewHref(url);
  let grid: Grid;
  try {
    grid = await onProject(s, "project view export", (a) =>
      ProjectsClient.viewExport(a, found.id, Number(viewNumber), href.query()),
    );
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 403))
      return undefined;
    throw e;
  }
  const visible = href.overrides.visibleFields ?? grid.view.visibleFields;
  return {
    name: fileName(`${grid.project.title} - ${grid.view.name}`),
    csv: csvOf(grid, visible, url.origin),
  };
}

/** The file as a download, named for the Project and the view. */
export function csvResponse(file: ViewExport): Response {
  const ascii = file.name.replace(/[^\x20-\x7e]/g, "_");
  return new Response(file.csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      "cache-control": "private, no-store",
    },
  });
}
