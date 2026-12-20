// An insights chart's drawing (components/projects/InsightsChart.astro): its series in the fixed
// categorical order, with Other (folded by the Project, past the palette) last, its scale's clean
// ticks, and each X value's total. The method is the dataviz skill's: color follows the group (its place in the
// field's order, never its rank), one axis, a legend for two or more series.

import type { FieldType, FieldVal, Insights } from "@githost/repo/projects";

export interface Series {
  readonly key: string;
  readonly name: string;
  /** Its slot, 1 to the Project's CHART_SLOTS; 0 for Other and "No <field>". */
  readonly slot: number;
  /** One value per X value, in order: null where there's nothing to measure, drawn as no mark. */
  readonly values: readonly (number | null)[];
}

export interface ChartModel {
  readonly x: readonly { readonly key: string; readonly name: string }[];
  readonly series: readonly Series[];
  /** Each X value measured over all its items (the table's "in all"). */
  readonly totals: readonly (number | null)[];
  /** Each X value's stack: the drawn values added, as a stacked layout piles them. */
  readonly stacks: readonly number[];
  /** Whether values add up (a count or sum), so a stack's height is a number worth writing. */
  readonly additive: boolean;
  /** The scale's top and its ticks, from 0. */
  readonly top: number;
  readonly ticks: readonly number[];
  readonly stacked: boolean;
  readonly horizontal: boolean;
  readonly line: boolean;
}

/** Clean ticks from 0 past `max`: steps of 1, 2 or 5 times a power of ten, about four of them. */
export function ticksOf(
  max: number,
  whole: boolean,
): { top: number; ticks: number[] } {
  if (!(max > 0)) return { top: 1, ticks: [0, 1] };
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  let step = [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
  if (whole) step = Math.max(1, Math.round(step));
  const top = Math.ceil(max / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let t = 0; t <= top + step / 2; t += step)
    ticks.push(Number(t.toPrecision(12)));
  return { top, ticks };
}

const UNGROUPABLE: ReadonlySet<FieldType> = new Set<FieldType>([
  "TITLE",
  "REVIEWERS",
  "LINKED_PULL_REQUESTS",
  "SUB_ISSUES_PROGRESS",
]);

/** Whether a chart can put a field along its X axis, or group by it. */
export const goesAcross = (f: FieldVal): boolean =>
  !UNGROUPABLE.has(f.dataType);

/** A number as an axis or a label writes it: in full under 10,000, compact past it. */
export function numberText(n: number): string {
  if (Math.abs(n) >= 10_000)
    return new Intl.NumberFormat("en-US", {
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(n);
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(n);
}

/** A drawn value: nothing to measure draws nothing, so it adds nothing to a stack or a scale. */
export const drawn = (v: number | null | undefined): number =>
  v === null || v === undefined ? 0 : v;

/** What a chart's drawing reads of the Project's answer. */
export type ChartRead = Pick<
  Insights,
  "chart" | "x" | "groups" | "values" | "totals" | "other"
>;

export function chartModel(read: ChartRead): ChartModel {
  const { chart, x, groups, values, other } = read;
  // "No <field>" is neutral, as Other is, and takes no slot: the strong colors go to real values.
  let slot = 0;
  const series: Series[] = groups.map((g, i) => ({
    key: g.key,
    name: g.name,
    slot: g.key === "none" ? 0 : ++slot,
    values: x.map((_, xi) => values[xi]?.[i] ?? null),
  }));
  if (other !== null)
    series.push({
      key: "other",
      name: `Other (${String(other.groups)})`,
      slot: 0,
      values: other.values,
    });
  const stacks = x.map((_, xi) =>
    series.reduce((a, s) => a + drawn(s.values[xi]), 0),
  );
  const stacked =
    chart.layout === "stacked_column" || chart.layout === "stacked_bar";
  const line = chart.layout === "line";
  const max = stacked
    ? Math.max(0, ...stacks)
    : Math.max(0, ...series.flatMap((s) => s.values.map(drawn)));
  const whole = series.every((s) =>
    s.values.every((v) => v === null || Number.isInteger(v)),
  );
  const { top, ticks } = ticksOf(max, whole);
  return {
    x: x.map((h) => ({ key: h.key, name: h.name })),
    series,
    totals: read.totals,
    stacks,
    additive: chart.sumField === null || chart.measure === "sum",
    top,
    ticks,
    stacked,
    horizontal: chart.layout === "bar" || chart.layout === "stacked_bar",
    line,
  };
}
