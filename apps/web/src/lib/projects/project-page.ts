// A Project view's page, read (docs/contributing/projects.md):
// the Project's number named in the directory, then, at once, the view's page with the address's
// overrides (GET /views/:n/page: the Grid or the roadmap, by the layout applied), which carries the
// view tabs and the caller's role too.
//
// Bounds, in subrequests: projectPage 2 (directory 1, the page 1), 3 with a cell's Load more or a
// group's Show more (its page, beside it), whatever the layout; firstViewPath 2 (directory 1, the
// views 1).

import { HttpError } from "@githost/lib/http-error";
import { projectByNumber } from "@githost/directory/project-reads";
import * as ProjectsClient from "@githost/repo/projects-client";
import type {
  Grid,
  GridGroup,
  Roadmap,
  RoadmapGroup,
  ProjectRole,
  ProjectVal,
  ProjectView,
  ViewTab,
  ViewVal,
} from "@githost/repo/projects";
import type { DirectoryProject } from "@githost/directory/project-reads";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { viewHref, type DrawnLayout, type ViewHref } from "./view-href";
import { dateValue } from "../format";
import { dayOf, isoOf, windowOf } from "../roadmap";
import { outcomeOf, type Outcome } from "./moves";

/** Whose Projects a route is under: an organization's (`/orgs/:org`) or a person's (`/users/:user`). */
export type OwnerRoute = "orgs" | "users";

/** The route's parameters, as Astro gives them. */
export interface ProjectRoute {
  readonly kind: OwnerRoute;
  readonly owner: string;
  readonly number: string;
}

/** What a layout may offer the viewer (VIEWS.md LayoutProps `can`). */
export interface ProjectCan {
  readonly write: boolean;
  readonly admin: boolean;
}

/** Where a cell holds a later page right after its first, with the pages between left out. */
export interface CellGap {
  readonly group: string;
  readonly column: string;
}

export interface ProjectPage {
  readonly project: ProjectVal;
  /** The view as saved. */
  readonly view: ViewVal;
  /** Every view, in order: the tabs. */
  readonly views: readonly ViewTab[];
  /** What every layout's read answers alike: the filter applied, its errors, the count, the fields. */
  readonly frame: Frame;
  /** The Grid, for a board or a table; undefined for a roadmap. */
  readonly grid: Grid | undefined;
  readonly role: ProjectRole;
  readonly can: ProjectCan;
  /** The address, with overrides that equal the saved view dropped. */
  readonly href: ViewHref;
  /** The layout drawn: the address's, else the view's. */
  readonly layout: DrawnLayout;
  readonly gap: CellGap | undefined;
  /** A roadmap's read, when the layout drawn is a roadmap. */
  readonly roadmap: Roadmap | undefined;
  /** Today (YYYY-MM-DD, UTC): where a roadmap opens. */
  readonly today: string;
  /** What the viewer's last write did, from its redirect's address (lib/projects/project-write.ts). */
  readonly outcome: Outcome | undefined;
}

/** The parts of a Grid that a roadmap's read answers too. */
export type Frame = Pick<
  Grid,
  | "project"
  | "view"
  | "views"
  | "role"
  | "applied"
  | "filterErrors"
  | "manualOrder"
  | "fields"
  | "total"
  | "slice"
>;

/** A page from its read. */
function framed(
  frame: Frame,
  href: ViewHref,
  layout: DrawnLayout,
  grid: Grid | undefined,
  roadmap: Roadmap | undefined,
  gap: CellGap | undefined,
  today: string,
  outcome: Outcome | undefined,
): ProjectPage {
  return {
    project: frame.project,
    view: frame.view,
    views: frame.views,
    frame,
    grid,
    role: frame.role,
    can: {
      write: frame.role === "write" || frame.role === "admin",
      admin: frame.role === "admin",
    },
    href,
    layout,
    gap,
    roadmap,
    today,
    outcome,
  };
}

const NUMBER = /^[1-9]\d{0,9}$/;

const is404 = (e: unknown): boolean =>
  e instanceof HttpError && e.status === 404;

/** Which Project a route names: enough to ask it, and nothing it says of itself. */
export type Located = Pick<
  DirectoryProject,
  "id" | "number" | "ownerId" | "ownerLogin" | "ownerType"
>;

/**
 * The Project a route names, from the directory; undefined for none (or one of another kind of owner). The
 * directory doesn't know who may see it, so what it's called comes from the Project itself (`readable`).
 */
export async function located(
  s: Services,
  route: ProjectRoute,
): Promise<Located | undefined> {
  if (!NUMBER.test(route.number)) return undefined;
  s.budget.spend("directory project by number");
  const found = await projectByNumber(
    await s.directory(),
    route.owner,
    Number(route.number),
  );
  const ownerType = route.kind === "orgs" ? "Organization" : "User";
  if (found?.ownerType !== ownerType) return undefined;
  // Signed out, a private one is answered here, after the same one call as a number that names
  // none, so nothing about the answer tells them apart. The Project itself refuses it too.
  if (!found.public && s.viewerId === null) return undefined;
  const { id, number, ownerId, ownerLogin } = found;
  return { id, number, ownerId, ownerLogin, ownerType };
}

/**
 * The Project a route names, as it answers this reader (`located`'s read, and 1 more): undefined where there's
 * none, or none they may see. For a page that shows a Project it doesn't otherwise read.
 */
export async function readable(
  s: Services,
  route: ProjectRoute,
): Promise<ProjectView | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  try {
    return await onProject(s, "project", (a) =>
      ProjectsClient.get(a, found.id),
    );
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 403))
      return undefined;
    throw e;
  }
}

/**
 * The Project a form changes (`readable`'s 2). Every form's write finds it by this, before it looks at what was
 * sent: one the viewer can't open answers whatever they send as a number that names none does.
 */
export const opened = async (
  s: Services,
  route: ProjectRoute,
): Promise<Located | undefined> => (await readable(s, route))?.project;

/** The views in their order (the Domain answers them so; sorted again, as the tabs depend on it). */
const inOrder = (views: readonly ViewVal[]): ViewVal[] =>
  [...views].sort((a, b) => a.position - b.position);

/** `/projects/:n`'s target: the first view's path; undefined when there's no such Project. */
export async function firstViewPath(
  s: Services,
  route: ProjectRoute,
  base: string,
): Promise<string | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  try {
    const { views } = await onProject(s, "project views", (a) =>
      ProjectsClient.views(a, found.id),
    );
    const first = inOrder(views)[0];
    return first === undefined
      ? undefined
      : base.replace(/\/+$/, "") + "/views/" + String(first.number);
  } catch (e) {
    if (is404(e)) return undefined;
    throw e;
  }
}

/** The cell `more` asked for, its page appended to its first; the rest of the Grid as it was. */
function appended(grid: Grid, page: Grid): Grid {
  const more = page.groups[0];
  const cell = more?.cells[0];
  if (more === undefined || cell === undefined) return grid;
  const groups = grid.groups.map((g): GridGroup =>
    g.key !== more.key
      ? g
      : {
          ...g,
          cells: g.cells.map((c) =>
            c.column !== cell.column
              ? c
              : { ...c, rows: [...c.rows, ...cell.rows], after: cell.after },
          ),
        },
  );
  return { ...grid, groups, unasked: grid.unasked || page.unasked };
}

/** The group `more` asked for, its page appended to its first. */
function appendedRoadmap(first: Roadmap, page: Roadmap): Roadmap {
  const more = page.groups[0];
  if (more === undefined) return first;
  const groups = first.groups.map((g): RoadmapGroup =>
    g.key !== more.key
      ? g
      : { ...g, rows: [...g.rows, ...more.rows], after: more.after },
  );
  return { ...first, groups, unasked: first.unasked || page.unasked };
}

/**
 * A view's page: undefined when the route names no Project, or no view of it, or one the viewer
 * can't see (the Project answers 404).
 */
export async function projectPage(
  s: Services,
  route: ProjectRoute,
  viewNumber: string,
  url: URL,
): Promise<ProjectPage | undefined> {
  if (!NUMBER.test(viewNumber)) return undefined;
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const n = Number(viewNumber);
  const asked = viewHref(url);
  // The reader's own day: what's due today isn't late, and Today is where they are.
  const today = dateValue(Date.now());
  try {
    // One read, the view's page: the Grid or the roadmap, by the layout applied (the address's, else
    // the saved one). A cell's Load more or a group's Show more is the same read for that one cell,
    // beside it. A roadmap lists its milestones for the window its zoom draws around `at`; before the
    // saved zoom is known, that's Year's, which holds the others'.
    const w = windowOf(
      asked.overrides.zoom ?? "year",
      dayOf(asked.overrides.at ?? today),
    );
    const window = { from: isoOf(w.start), to: isoOf(w.end - 1) };
    const moreQuery = asked.roadmapMoreQuery(window);
    const [read, more] = await Promise.all([
      onProject(s, "project view page", (a) =>
        ProjectsClient.page(a, found.id, n, asked.roadmapQuery(window)),
      ),
      moreQuery === undefined
        ? Promise.resolve(undefined)
        : onProject(s, "project view page cell", (a) =>
            ProjectsClient.page(a, found.id, n, moreQuery),
          ),
    ]);
    if (read.kind === "roadmap") {
      const roadmap =
        more?.kind === "roadmap"
          ? appendedRoadmap(read.roadmap, more.roadmap)
          : read.roadmap;
      return framed(
        roadmap,
        asked.settled(roadmap.view),
        "roadmap",
        undefined,
        roadmap,
        undefined,
        today,
        outcomeOf(url.searchParams),
      );
    }
    const grid = read.grid;
    const layout: DrawnLayout =
      asked.overrides.layout ??
      (grid.view.layout === "board" ? "board" : "table");
    // A later page right after the first: the pages between are left out (the cursor is opaque).
    const first =
      asked.more === undefined
        ? undefined
        : grid.groups
            .find((g) => g.key === asked.more?.group)
            ?.cells.find((c) => c.column === asked.more?.column);
    const gap =
      asked.more !== undefined &&
      first !== undefined &&
      first.after !== asked.more.after
        ? { group: asked.more.group, column: asked.more.column }
        : undefined;
    const whole = more?.kind === "grid" ? appended(grid, more.grid) : grid;
    return framed(
      whole,
      asked.settled(grid.view),
      layout,
      whole,
      undefined,
      gap,
      today,
      outcomeOf(url.searchParams),
    );
  } catch (e) {
    if (is404(e)) return undefined;
    // An address whose changes the view can't take (a board's columns by a multi-select, a field
    // that isn't there): the view as saved, saying why, never an error page. One more read, once.
    if (e instanceof HttpError && e.status === 422 && url.search !== "") {
      const saved = await projectPage(
        s,
        route,
        viewNumber,
        new URL(url.pathname, url),
      );
      if (saved === undefined) return undefined;
      const why = e.message.replace(/^[a-z_]+: /, "");
      return {
        ...saved,
        outcome: {
          kind: "refused",
          item: undefined,
          said: `This address asks the view for something it can't do: ${why}. It's shown as saved.`,
          undo: undefined,
        },
      };
    }
    throw e;
  }
}
