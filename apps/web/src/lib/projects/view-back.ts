// Where a Project's "Create new issue…" goes back to: the view it was started from, with the column's
// or group's values the new issue takes (GitHub's "Create new issue" from a board column). It rides
// from Add item, through the repository chooser (lib/projects/new-issue.ts), to the repository's own
// New issue, which opens the issue and then hands it to addOpenedTo (lib/projects/project-write.ts).
//
// In an address or a form it's `back=<the view's path>`, `v=<fieldId>:<key>` for each value (as Add
// item's form carries them) and `field=<the board's column field>`.

import type { DirectoryProject } from "@githost/directory/project-reads";
import type { Services } from "../services/request";
import * as ProjectsClient from "@githost/repo/projects-client";
import { keyName, keySetOf, keySetText, type KeySet } from "./moves";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";

/** What the address or form asks to go back to, before the Project is found. */
export interface BackAsked {
  /** The view's path: /orgs/<owner>/projects/<n>/views/<v>, or /users/…. */
  readonly path: string;
  readonly route: ProjectRoute;
  readonly values: readonly KeySet[];
  readonly field: number | undefined;
}

/** Where to go back to, its Project found and visible to the viewer. */
export interface ViewBack {
  readonly path: string;
  readonly projectId: number;
  readonly values: readonly KeySet[];
  readonly field: number | undefined;
}

/** A Project's view, by path: nothing else is a place to go back to. */
const VIEW =
  /^\/(orgs|users)\/([^/]{1,100})\/projects\/([1-9]\d{0,9})\/views\/([1-9]\d{0,9})$/;
/** The most values a place has: a column and a lane, each a field. */
const MAX_VALUES = 8;

/** The place asked for, or undefined when the address names none (or a path that isn't a view). */
export function backAsked(
  get: (k: string) => string,
  all: (k: string) => readonly string[],
): BackAsked | undefined {
  const path = get("back");
  const m = VIEW.exec(path);
  if (m === null) return undefined;
  const fieldRaw = get("field");
  const field = /^[1-9]\d{0,9}$/.test(fieldRaw) ? Number(fieldRaw) : undefined;
  return {
    path,
    route: {
      kind: m[1] === "orgs" ? "orgs" : "users",
      owner: decodeURIComponent(m[2] ?? ""),
      number: m[3] ?? "",
    },
    values: all("v")
      .flatMap((x) => keySetOf(x) ?? [])
      .slice(0, MAX_VALUES),
    field,
  };
}

/** Its Project, as the viewer may see it (1 subrequest), or undefined when they can't. */
export async function viewBack(
  s: Services,
  asked: BackAsked,
): Promise<
  { readonly back: ViewBack; readonly project: DirectoryProject } | undefined
> {
  const project = await located(s, asked.route);
  if (project === undefined) return undefined;
  return {
    back: {
      path: asked.path,
      projectId: project.id,
      values: asked.values,
      field: asked.field,
    },
    project,
  };
}

/** It again, as an address's or a form's pairs, to carry it one step further. */
export function backPairs(b: {
  readonly path: string;
  readonly values: readonly KeySet[];
  readonly field: number | undefined;
}): [string, string][] {
  return [
    ["back", b.path],
    ...b.values.map((v): [string, string] => ["v", keySetText(v)]),
    ...(b.field === undefined
      ? []
      : [["field", String(b.field)] as [string, string]]),
  ];
}

/**
 * Where in the view the new issue goes, as its heading names it ("Todo", "No Status"): the board's
 * column, else the first value it carries. One read, of the Project's fields, and only when it
 * carries a value.
 */
export async function placeName(
  s: Services,
  back: ViewBack,
): Promise<string | undefined> {
  const value =
    back.values.find((v) => v.fieldId === back.field) ?? back.values[0];
  if (value === undefined) return undefined;
  const { fields } = await onProject(s, "project fields", (a) =>
    ProjectsClient.fields(a, back.projectId),
  );
  const field = fields.find((f) => f.fieldId === value.fieldId);
  return field === undefined ? undefined : keyName(field, value.key);
}
