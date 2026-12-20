// A Project's Insights page (GitHub's Insights): it opens on the burn-up (its items open and closed
// over time), and draws a current chart from the Project's items when the URL names one (`chart`, a
// saved chart's number or "status" for the default, or a change to one), the saved charts beside it, read and written for /orgs|/users/:x/projects/:n/insights. The
// query carries unsaved changes (layout, X axis, grouping, what's summed, filter), as GitHub's does,
// until they're saved to the chart or to a new one. The Project decides who may save (a writer).
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then the insights or the
// burn-up (1). A
// write: the directory's number (1), then one POST, PATCH or DELETE (1), then a redirect.

import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import {
  BURNUP_RANGES,
  type Burnup,
  type BurnupRange,
  CHART_LAYOUTS,
  type ChartLayout,
  type ChartSave,
  type Insights,
  type InsightsQuery,
} from "@githost/repo/projects";
import { dateValue, momentOn } from "../format";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";

export interface InsightsPage {
  readonly read: Insights;
  readonly base: string;
  readonly here: string;
  /** The query's unsaved changes, as they were asked for. */
  readonly query: InsightsQuery;
  /** Whether the chart drawn differs from the one saved. */
  readonly changed: boolean;
}

const ID = /^[1-9]\d{0,9}$/;

const isLayout = (v: string): v is ChartLayout =>
  (CHART_LAYOUTS as readonly string[]).includes(v);

/** The page's query: what it doesn't understand it leaves out, so a stale link still draws a chart. */
export function insightsQuery(url: URL): InsightsQuery {
  const p = url.searchParams;
  const num = (k: string): number | null => {
    const v = p.get(k) ?? "";
    return ID.test(v) ? Number(v) : null;
  };
  const clearable = (k: string): { field: number | null } | null => {
    const v = p.get(k);
    if (v === null) return null;
    if (v === "" || v === "none") return { field: null };
    return ID.test(v) ? { field: Number(v) } : null;
  };
  const layout = p.get("layout") ?? "";
  const filter = p.get("filter");
  return {
    chart: num("chart"),
    layout: isLayout(layout) ? layout : null,
    xField: num("xField"),
    groupField: clearable("groupField"),
    sumField: clearable("sumField"),
    filter: filter === null ? null : filter.slice(0, 1024),
  };
}

/** A URL naming no chart and no change to one draws the burn-up, GitHub's default. */
export function isBurnup(url: URL): boolean {
  const p = url.searchParams;
  return !["chart", "layout", "xField", "groupField", "sumField"].some((k) =>
    p.has(k),
  );
}

export interface BurnupPage {
  readonly read: Burnup;
  readonly base: string;
  readonly here: string;
  /** The date fields' days: a custom range's as asked for, else the days drawn. */
  readonly from: string;
  readonly to: string;
}

/**
 * A Project past the size its charts are drawn at (projects.ts MAX_COPIED_ITEMS): what to say in
 * their place. It names no Project, since all that's known is that the read was refused.
 */
export interface TooLarge {
  readonly tooLarge: true;
  readonly base: string;
}

const isRange = (v: string): v is BurnupRange =>
  (BURNUP_RANGES as readonly string[]).includes(v);

const HOUR = 3_600_000;

/**
 * A custom range's days as moments in the reader's zone, either one left out for everything on that
 * side, the two taken in order. Its start is noon on its first day, so that a clock change in the
 * range adds no day: the first point is that day's end either way.
 */
export function customSpan(
  from: string,
  to: string,
): { readonly from: number | null; readonly to: number | null } {
  const [a, b] =
    from !== "" && to !== "" && from > to ? [to, from] : [from, to];
  return {
    from: momentOn(a, "12:00:00.000") ?? null,
    to: momentOn(b, "23:59:59.999") ?? null,
  };
}

/** The burn-up's read; undefined when the route names no Project the viewer can see. */
export async function burnupPage(
  s: Services,
  route: ProjectRoute,
  url: URL,
): Promise<BurnupPage | TooLarge | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const named = url.searchParams.get("range") ?? "";
  const range = isRange(named) ? named : "2w";
  const days = (k: string): string =>
    range === "custom" ? (url.searchParams.get(k) ?? "") : "";
  const asked = customSpan(days("from"), days("to"));
  const filter = (url.searchParams.get("filter") ?? "").trim().slice(0, 1024);
  try {
    const read = await onProject(s, "project burn-up", (a) =>
      ProjectsClient.burnup(a, found.id, {
        range,
        ...asked,
        filter: filter === "" ? null : filter,
      }),
    );
    const base = projectBase(route, read.project.number);
    // A range that ended on an earlier day has a point at each day's end. Where the clocks changed
    // within it that's an hour off, past midnight on one side, so its points are dated an hour sooner.
    const ended = asked.to !== null && read.to === asked.to;
    return {
      read: ended
        ? {
            ...read,
            points: read.points.map((p) => ({ ...p, at: p.at - HOUR })),
          }
        : read,
      base,
      here: `${base}/insights`,
      from: dateValue(asked.from ?? read.from),
      to: dateValue(asked.to ?? read.to),
    };
  } catch (e) {
    if (is4xx(e, 404)) return undefined;
    if (is4xx(e, 422))
      return { tooLarge: true, base: projectBase(route, found.number) };
    throw e;
  }
}

const is4xx = (e: unknown, status: number): boolean =>
  e instanceof HttpError && e.status === status;

/** The page's read; undefined when the route names no Project (or chart) the viewer can see. */
export async function insightsPage(
  s: Services,
  route: ProjectRoute,
  url: URL,
): Promise<InsightsPage | TooLarge | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const query = insightsQuery(url);
  const ask = (q: InsightsQuery) =>
    onProject(s, "project insights", (a) =>
      ProjectsClient.insights(a, found.id, q),
    );
  let read: Insights;
  try {
    read = await ask(query);
  } catch (e) {
    if (is4xx(e, 404)) return undefined;
    // A change that can't be drawn (a field gone, one that can't go there): the chart as saved.
    if (!is4xx(e, 422)) throw e;
    try {
      read = await ask({ ...EMPTY, chart: query.chart });
    } catch (again) {
      // As saved, it's refused only for the Project's size.
      if (!is4xx(again, 422)) throw again;
      return { tooLarge: true, base: projectBase(route, found.number) };
    }
  }
  const base = projectBase(route, read.project.number);
  const saved = read.charts.find((c) => c.number === read.chart.number);
  const c = read.chart;
  const changed =
    saved === undefined ||
    saved.layout !== c.layout ||
    saved.xField !== c.xField ||
    saved.groupField !== c.groupField ||
    saved.sumField !== c.sumField ||
    (saved.filter ?? "") !== (c.filter ?? "");
  return { read, base, here: `${base}/insights`, query, changed };
}

const EMPTY: InsightsQuery = {
  chart: null,
  layout: null,
  xField: null,
  groupField: null,
  sumField: null,
  filter: null,
};

/** What an insights form posts. */
type Action = "save" | "new" | "rename" | "delete";

const ACTIONS: ReadonlySet<string> = new Set<Action>([
  "save",
  "new",
  "rename",
  "delete",
]);

/**
 * A chart's forms: save the drawn chart's changes to it, save it as a new chart (or start a new one),
 * rename it, delete it; then the page again, on the chart, with what happened.
 */
export async function insightsWrite(
  s: Services,
  route: ProjectRoute,
  request: Request,
): Promise<string | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const here = `${projectBase(route, found.number)}/insights`;
  const form = await request.formData();
  const str = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v : "";
  };
  const back = (
    kind: "done" | "failed",
    text: string,
    chart?: number,
  ): string => {
    const p = new URLSearchParams();
    if (chart !== undefined && chart > 0) p.set("chart", String(chart));
    p.set(kind, text);
    return `${here}?${p.toString()}`;
  };
  const action = str("action");
  const number = ID.test(str("chart")) ? Number(str("chart")) : 0;
  if (!ACTIONS.has(action))
    return back("failed", "Nothing was changed.", number);
  const idOrNull = (k: string): number | null =>
    ID.test(str(k)) ? Number(str(k)) : null;
  const layout = str("layout");
  const drawn = (): Omit<ChartSave, "name"> => ({
    layout: isLayout(layout) ? layout : "column",
    xField: idOrNull("xField") ?? 0,
    groupField: idOrNull("groupField"),
    sumField: idOrNull("sumField"),
    filter: str("filter").trim() === "" ? null : str("filter").trim(),
  });
  const name = str("name").trim();
  try {
    switch (action) {
      case "new": {
        const made = await onProject(s, "project chart", (a) =>
          ProjectsClient.createChart(a, found.id, {
            ...drawn(),
            name: name === "" ? "Untitled chart" : name,
          }),
        );
        return back(
          "done",
          `Saved ${name === "" ? "Untitled chart" : name}.`,
          made,
        );
      }
      case "save":
        if (number === 0) return back("failed", "Nothing was changed.");
        await onProject(s, "project chart", (a) =>
          ProjectsClient.patchChart(a, found.id, number, drawn()),
        );
        return back("done", "Saved the chart.", number);
      case "rename":
        if (number === 0) return back("failed", "Nothing was changed.");
        await onProject(s, "project chart", (a) =>
          ProjectsClient.patchChart(a, found.id, number, { name }),
        );
        return back("done", `Renamed it ${name}.`, number);
      default:
        if (number === 0) return back("failed", "Nothing was changed.");
        await onProject(s, "project chart", (a) =>
          ProjectsClient.deleteChart(a, found.id, number),
        );
        return back("done", "Deleted the chart.");
    }
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404 && number === 0) return undefined;
    return back(
      "failed",
      e.status === 403
        ? "Only people who can write to this Project save its charts."
        : e.status === 404
          ? "That chart is gone."
          : `That didn't work: ${e.message}.`,
      e.status === 404 ? undefined : number,
    );
  }
}
