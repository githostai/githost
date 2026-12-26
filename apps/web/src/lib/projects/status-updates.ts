// A Project's status updates (GitHub's), read and written for /orgs|/users/:x/projects/:n/updates:
// the newest first, ten to a page. Anyone who reads the Project reads them; anyone who may change it
// posts one; its writer or an admin edits or deletes it (the Project decides, and says 403 else).
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then the page (1). A write:
// the Project (2, `opened`), then one POST, PATCH or DELETE (1), then a redirect.

import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import type {
  FramedStatusUpdates,
  StatusUpdateSave,
  StatusUpdateStatus,
  StatusUpdateVal,
} from "@githost/repo/projects";
import { cursorAt, withCursor, type CursorAt } from "../cursor-trail";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, opened, type ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";
import { statusFormOf } from "./status-form";

/** The updates a page holds. */
const LISTED = 10;

export interface StatusPage {
  readonly read: FramedStatusUpdates;
  /** The Project's path. */
  readonly base: string;
  /** This page's path. */
  readonly path: string;
  readonly at: CursorAt;
  /** The update being edited (`?edit=<id>`), when it's on this page and the viewer may. */
  readonly editing: StatusUpdateVal | undefined;
}

/** Whether `viewer` may edit or delete `u` on a Project where their role is `role`. */
export const mayChange = (
  u: StatusUpdateVal,
  role: FramedStatusUpdates["role"],
  viewer: number | null,
): boolean => role === "admin" || (role === "write" && u.creator.id === viewer);

/** The page's read; undefined when the route names no Project the viewer can see. */
export async function statusPage(
  s: Services,
  route: ProjectRoute,
  url: URL,
): Promise<StatusPage | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const at = cursorAt(url);
  try {
    const read = await onProject(s, "project status updates", (a) =>
      ProjectsClient.statusUpdates(a, found.id, {
        first: LISTED,
        after: at.cursor ?? null,
      }),
    );
    const base = projectBase(route, read.project.number);
    const edit = Number(url.searchParams.get("edit"));
    const editing = read.updates.find(
      (u) => u.id === edit && mayChange(u, read.role, s.viewerId),
    );
    return { read, base, path: `${base}/updates`, at, editing };
  } catch (e) {
    // No Project for this viewer, or a cursor this list never gave.
    if (e instanceof HttpError && (e.status === 404 || e.status === 400))
      return undefined;
    throw e;
  }
}

/** An update posted, changed or deleted; then this page again, saying what happened. */
export async function statusWrite(
  s: Services,
  route: ProjectRoute,
  url: URL,
  request: Request,
): Promise<string | undefined> {
  const found = await opened(s, route);
  if (found === undefined) return undefined;
  const at = cursorAt(url);
  const here = withCursor(
    `${projectBase(route, found.number)}/updates`,
    at.cursor,
    at.trail,
  );
  const back = (kind: "done" | "failed", text: string, also = ""): string =>
    `${here}${here.includes("?") ? "&" : "?"}${new URLSearchParams({ [kind]: text }).toString()}${also}`;
  const form = statusFormOf(
    await request.formData().catch(() => new FormData()),
  );
  if ("bad" in form) return back("failed", `Nothing changed: ${form.bad}.`);
  try {
    if (form.op === "status-delete") {
      await onProject(s, "project status delete", (a) =>
        ProjectsClient.deleteStatusUpdate(a, found.id, form.id),
      );
      return back("done", "Deleted the status update.");
    }
    if (form.op === "status-edit") {
      await onProject(s, "project status edit", (a) =>
        ProjectsClient.patchStatusUpdate(a, found.id, form.id, form.save),
      );
      return back(
        "done",
        "Saved the status update.",
        `#update-${String(form.id)}`,
      );
    }
    const made = await onProject(s, "project status post", (a) =>
      ProjectsClient.createStatusUpdate(a, found.id, form.save),
    );
    return back(
      "done",
      `Posted: ${statusWords(made.status) ?? "a status update"}.`,
      `#update-${String(made.id)}`,
    );
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return back(
      "failed",
      e.status === 403
        ? "Only someone who may change this Project posts a status update, and only its writer or an admin changes one."
        : e.status === 404
          ? "Nothing changed: that status update isn't here now."
          : `Nothing changed: ${e.message.replace(/\.$/, "")}.`,
    );
  }
}

/** A status in words, GitHub's; undefined for none. */
export function statusWords(s: StatusUpdateStatus | null): string | undefined {
  return s === null ? undefined : WORDS[s];
}

const WORDS: Readonly<Record<StatusUpdateStatus, string>> = {
  ON_TRACK: "On track",
  AT_RISK: "At risk",
  OFF_TRACK: "Off track",
  INACTIVE: "Inactive",
  COMPLETE: "Complete",
};

export type { StatusUpdateSave };
