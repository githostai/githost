// A Project's Insights page (GitHub's Insights): it opens on the burn-up (its items open and closed
// over time), and draws another chart when the URL names one (`chart`, a saved chart's number or
// "status" for the default, or a change to one), the saved charts beside it, read and written for
// /orgs|/users/:x/projects/:n/insights. A chart has a field along its X axis (InsightsPage) or
// Time (BurnupPage, as the burn-up is). The query carries unsaved changes (X axis, layout or range,
// grouping, what's summed, filter), as GitHub's does, until they're saved to the chart or to a new
// one. The Project decides who may save (a writer).
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then the insights or the
// burn-up (1). A
// write: the directory's number (1), then one POST, PATCH or DELETE (1), then a redirect.

import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import {
  BURNUP_RANGES,
  type Burnup,
  type BurnupQuery,
  type BurnupRange,
  CHART_LAYOUTS,
  CHART_MEASURES,
  type ChartDrawn,
  type ChartLayout,
  type ChartMeasure,
  type ChartVal,
  type Insights,
  type InsightsQuery,
} from "@githost/repo/projects";
import { dateValue, momentOn } from "../format";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";

export interface InsightsPage {
  readonly kind: "field";
  readonly read: Insights;
  readonly base: string;
  readonly here: string;
  /** Whether the chart drawn differs from the one saved. */
  readonly changed: boolean;
}

const ID = /^[1-9]\d{0,9}$/;

const isLayout = (v: string): v is ChartLayout =>
  (CHART_LAYOUTS as readonly string[]).includes(v);

const measureOf = (v: string): ChartMeasure | undefined =>
  CHART_MEASURES.find((m) => m === v);

/** The Y-axis's words for each measure, as GitHub's menu has them. */
export const MEASURE_NAMES: Readonly<Record<ChartMeasure, string>> = {
  sum: "Sum",
  average: "Average",
  min: "Minimum",
  max: "Maximum",
};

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
    measure: measureOf(p.get("measure") ?? "") ?? null,
    filter: filter === null ? null : filter.slice(0, 1024),
  };
}

/** Whether a URL asks for a chart over time: Time on the X axis, a range, or no chart and no change to one (GitHub's default). */
export function isBurnup(url: URL): boolean {
  const p = url.searchParams;
  // A field on the X axis is a chart of fields, whatever else the form sent. Otherwise a range is only
  // a chart over time's, so a link giving one opens it over time.
  const x = p.get("xField");
  if (x !== null && x !== "time") return false;
  if (x === "time" || p.has("range")) return true;
  return ![
    "chart",
    "layout",
    "xField",
    "groupField",
    "sumField",
    "measure",
  ].some((k) => p.has(k));
}

export interface BurnupPage {
  readonly kind: "time";
  readonly read: Burnup;
  readonly base: string;
  readonly here: string;
  /** The date fields' days: a custom range's as asked for (empty: everything on that side), else the days drawn. */
  readonly from: string;
  readonly to: string;
  /** Whether the chart drawn differs from the saved one it is (never the Project's own Burn up). */
  readonly changed: boolean;
}

/**
 * A Project past the size its charts are drawn at (projects.ts MAX_COPIED_ITEMS): what to say in
 * their place. It names no Project, since all that's known is that the read was refused.
 */
export interface TooLarge {
  readonly kind: "too-large";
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

/** The burn-up's query: what it doesn't understand it leaves out, as insightsQuery does. */
export function burnupQuery(url: URL): BurnupQuery {
  const p = url.searchParams;
  const { chart, sumField, filter } = insightsQuery(url);
  const named = p.get("range") ?? "";
  const range = isRange(named) ? named : null;
  const asked =
    range === "custom"
      ? customSpan(p.get("from") ?? "", p.get("to") ?? "")
      : { from: null, to: null };
  return { chart, range, ...asked, sumField, filter };
}

/** A chart over time, as its page shows it. */
function overTime(read: Burnup, base: string): BurnupPage {
  const c = read.chart;
  const day = (asked: number | null, drawn: number): string =>
    asked !== null
      ? dateValue(asked)
      : c.range === "custom"
        ? ""
        : dateValue(drawn);
  // A range that ended on an earlier day has a point at each day's end. Where the clocks changed
  // within it that's an hour off, past midnight on one side, so its points are dated an hour sooner.
  const ended = c.to !== null && read.to === c.to;
  return {
    kind: "time",
    read: ended
      ? { ...read, points: read.points.map((p) => ({ ...p, at: p.at - HOUR })) }
      : read,
    base,
    here: `${base}/insights`,
    from: day(c.from, read.from),
    to: day(c.to, read.to),
    // The Project's own Burn up is looked at over any range without being saved: New chart saves one.
    changed: read.charts.some((s) => s.number === c.number && !sameChart(c, s)),
  };
}

/** Whether two charts draw the same thing; a custom range's days are compared, as its fields hold them. */
function sameChart(a: ChartDrawn, b: ChartDrawn): boolean {
  if (a.sumField !== b.sumField || (a.filter ?? "") !== (b.filter ?? ""))
    return false;
  if (a.kind === "time") {
    const day = (at: number | null): string =>
      at === null ? "" : dateValue(at);
    return (
      b.kind === "time" &&
      a.range === b.range &&
      day(a.from) === day(b.from) &&
      day(a.to) === day(b.to)
    );
  }
  return (
    b.kind === "field" &&
    a.layout === b.layout &&
    a.xField === b.xField &&
    a.groupField === b.groupField &&
    (a.sumField === null || a.measure === b.measure)
  );
}

const is4xx = (e: unknown, status: number): boolean =>
  e instanceof HttpError && e.status === status;

/** The page's read; undefined when the route names no Project (or chart) the viewer can see. */
export async function insightsPage(
  s: Services,
  route: ProjectRoute,
  url: URL,
): Promise<InsightsPage | BurnupPage | TooLarge | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const burnup = isBurnup(url);
  const query = insightsQuery(url);
  const ask = (changes: boolean): Promise<Insights | Burnup> =>
    onProject(s, "project insights", (a) =>
      burnup && (changes || query.chart === null)
        ? ProjectsClient.burnup(
            a,
            found.id,
            changes
              ? burnupQuery(url)
              : burnupQuery(new URL(url.pathname, url)),
          )
        : ProjectsClient.insights(
            a,
            found.id,
            changes ? query : { ...EMPTY, chart: query.chart },
          ),
    );
  let read: Insights | Burnup;
  try {
    read = await ask(true);
  } catch (e) {
    if (is4xx(e, 404)) return undefined;
    // A change that can't be drawn (a field gone, one that can't go there): the chart as saved.
    if (!is4xx(e, 422)) throw e;
    try {
      read = await ask(false);
    } catch (again) {
      // As saved, it's refused only for the Project's size.
      if (!is4xx(again, 422)) throw again;
      return { kind: "too-large", base: projectBase(route, found.number) };
    }
  }
  const base = projectBase(route, read.project.number);
  if ("points" in read) return overTime(read, base);
  const c: ChartVal = read.chart;
  const saved = read.charts.find((x) => x.number === c.number);
  return {
    kind: "field",
    read,
    base,
    here: `${base}/insights`,
    changed: saved === undefined || !sameChart(c, saved),
  };
}

const EMPTY: InsightsQuery = {
  chart: null,
  layout: null,
  xField: null,
  groupField: null,
  sumField: null,
  measure: null,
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
  const drawn = (): ChartDrawn => {
    const both = {
      sumField: idOrNull("sumField"),
      filter: str("filter").trim() === "" ? null : str("filter").trim(),
    };
    if (str("xField") !== "time")
      return {
        kind: "field",
        layout: isLayout(layout) ? layout : "column",
        xField: idOrNull("xField") ?? 0,
        groupField: idOrNull("groupField"),
        measure: measureOf(str("measure")) ?? "sum",
        ...both,
      };
    const range = str("range");
    return {
      kind: "time",
      range: isRange(range) ? range : "2w",
      ...(range === "custom"
        ? customSpan(str("from"), str("to"))
        : { from: null, to: null }),
      ...both,
    };
  };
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
          ProjectsClient.patchChart(a, found.id, number, {
            name: null,
            drawn: drawn(),
          }),
        );
        return back("done", "Saved the chart.", number);
      case "rename":
        if (number === 0) return back("failed", "Nothing was changed.");
        await onProject(s, "project chart", (a) =>
          ProjectsClient.patchChart(a, found.id, number, { name, drawn: null }),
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
