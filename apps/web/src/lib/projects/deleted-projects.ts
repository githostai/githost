// A deleted Project (githost#885): kept for 90 days, and brought back whole by any of its admins. Its owner's
// are listed in Settings › Repositories, below the deleted repositories; and an admin who opens a page of one is
// sent to `…/projects/:n/deleted`, which says who deleted it and restores it. The Project decides who may
// (projects-ops.ts), and answers anybody else as for one that never was, so everybody else gets the 404.
//
// Bounds, in subrequests, beside the shell's: deletedOf 1 (the directory); deletedPage and deletedPath 2 (its id by
// its number, the Project); deletedWrite 3 (those two, then its restore or its end).

import { HttpError } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import {
  deletedProjectId,
  deletedProjects,
} from "@githost/directory/project-reads";
import * as ProjectsClient from "@githost/repo/projects-client";
import type { DeletedProjectVal } from "@githost/repo/projects";
import { formText } from "../form";
import { ownerProjectsPath } from "../format";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import type { ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";

/** Deleted Projects a page lists: the newest. */
export const DELETED_PROJECTS = 50;

/** A deleted Project's own page. */
export const deletedProjectPath = (
  kind: ProjectRoute["kind"],
  login: string,
  number: number,
): string =>
  `${projectBase({ kind, owner: login, number: String(number) }, number)}/deleted`;

/** One deleted Project as Settings lists it. */
export interface DeletedProjectRow {
  readonly number: number;
  readonly title: string;
  readonly deletedAt: number;
  /** Who deleted it, by login; null once nobody has that account. */
  readonly deletedBy: string | null;
  /** The login of the agent that made it; undefined where a person did. */
  readonly madeBy: string | undefined;
  /** When it's gone for good. */
  readonly until: number;
}

/**
 * `ownerId`'s deleted Projects, the newest DELETED_PROJECTS, and whether there are more. These titles are in no
 * other list: the caller shows them only to the owner, or an organization's owners.
 */
export async function deletedOf(
  s: Services,
  ownerId: number,
): Promise<{
  readonly rows: readonly DeletedProjectRow[];
  readonly more: boolean;
}> {
  s.budget.spend("directory deleted projects");
  const { items, next } = await deletedProjects(
    await s.directory(),
    ownerId,
    undefined,
    DELETED_PROJECTS,
  );
  return {
    rows: items.map((p) => ({
      number: p.number,
      title: p.title,
      deletedAt: p.deletedAt,
      deletedBy: p.deletedByLogin,
      madeBy: p.makerLogin,
      until: p.deletedAt + RESTORE_WINDOW_MS,
    })),
    more: next !== undefined,
  };
}

/** The deleted Project the route names, for its admins; undefined for anybody else, and signed out. */
export async function deletedPage(
  s: Services,
  route: ProjectRoute,
): Promise<DeletedProjectVal | undefined> {
  if (s.viewerId === null || !/^[1-9]\d{0,9}$/.test(route.number))
    return undefined;
  s.budget.spend("directory deleted project by number");
  const id = await deletedProjectId(
    await s.directory(),
    route.owner,
    Number(route.number),
  );
  if (id === undefined) return undefined;
  try {
    const project = await onProject(s, "project deleted", (a) =>
      ProjectsClient.deleted(a, id),
    );
    const kind = project.ownerType === "Organization" ? "orgs" : "users";
    return kind === route.kind ? project : undefined;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

/** Where a page of a Project that isn't there sends its viewer: the deleted Project's page, or nowhere (a 404). */
export async function deletedPath(
  s: Services,
  route: ProjectRoute,
): Promise<string | undefined> {
  const p = await deletedPage(s, route);
  return p === undefined
    ? undefined
    : deletedProjectPath(route.kind, p.ownerLogin, p.number);
}

/**
 * The deleted page's forms: restored, to the Project; deleted for good, to its owner's Projects. Refused, back to
 * the page with why. Undefined when the route names no deleted Project of the viewer's.
 */
export async function deletedWrite(
  s: Services,
  route: ProjectRoute,
  request: Request,
): Promise<string | undefined> {
  const project = await deletedPage(s, route);
  if (project === undefined) return undefined;
  const here = deletedProjectPath(
    route.kind,
    project.ownerLogin,
    project.number,
  );
  const form = await request.formData();
  const failed = (why: string, extra: Record<string, string> = {}): string =>
    `${here}?${new URLSearchParams({ ...extra, failed: why }).toString()}`;
  try {
    if (formText(form, "action") === "restore") {
      await onProject(s, "project restore", (a) =>
        ProjectsClient.restore(a, project.id),
      );
      return projectBase(route, project.number);
    }
    if (formText(form, "action") !== "end") return here;
    if (formText(form, "verify").trim() !== project.title.trim())
      return failed(
        "Type the Project's name exactly to confirm. Nothing was deleted.",
        { confirm: "end" },
      );
    await onProject(s, "project delete for good", (a) =>
      ProjectsClient.endDeleted(a, project.id),
    );
    return `${ownerProjectsPath(route.kind, project.ownerLogin)}?${new URLSearchParams({ done: `${project.title} is deleted for good.` }).toString()}`;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404)
      return failed(
        "It can't be restored any more, or somebody restored it first.",
      );
    return failed(
      e.type === "sign-in-required"
        ? "Only a person can delete a Project for good, not an agent."
        : `That didn't work: ${e.message}.`,
    );
  }
}
