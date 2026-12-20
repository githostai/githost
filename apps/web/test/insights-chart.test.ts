// An insights chart's model (lib/projects/insights-chart.ts): what it draws where a measure has
// nothing to measure, how a stack is piled, and where its totals and Other come from.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChartRead } from "../src/lib/projects/insights-chart.ts";
import { chartModel } from "../src/lib/projects/insights-chart.ts";

const read = (over: Partial<ChartRead>): ChartRead => {
  const base: ChartRead = {
    chart: {
      kind: "field",
      number: 1,
      name: "Points",
      layout: "stacked_column",
      xField: 1,
      groupField: 2,
      sumField: 3,
      measure: "average",
      filter: null,
    },
    x: [
      { key: "a", name: "Todo" },
      { key: "b", name: "Done" },
    ],
    groups: [
      { key: "none", name: "No Size" },
      { key: "s", name: "S" },
    ],
    values: [
      [2, null],
      [null, null],
    ],
    totals: [2, null],
    other: null,
  };
  return { ...base, ...over };
};

test("nothing to measure stays nothing: no mark, no stack, no number", () => {
  const m = chartModel(read({}));
  assert.deepEqual(
    m.series.map((s) => s.values),
    [
      [2, null],
      [null, null],
    ],
  );
  assert.deepEqual(m.stacks, [2, 0]);
  assert.deepEqual(m.totals, [2, null]);
  assert.equal(m.additive, false);
  assert.deepEqual(
    m.series.map((s) => s.slot),
    [0, 1],
  );
});

test("Other is the Project's, measured over its groups, never added up here", () => {
  const m = chartModel(read({ other: { groups: 3, values: [4, null] } }));
  const other = m.series.at(-1);
  assert.equal(other?.name, "Other (3)");
  assert.equal(other?.slot, 0);
  assert.deepEqual(other?.values, [4, null]);
  assert.deepEqual(m.stacks, [6, 0]);
});

test("a count or sum adds up, so its stack is a number worth writing", () => {
  const base = read({});
  const m = chartModel(
    read({
      chart: { ...base.chart, measure: "sum" },
      values: [
        [2, 1],
        [0, 0],
      ],
      totals: [3, 0],
    }),
  );
  assert.equal(m.additive, true);
  assert.deepEqual(m.stacks, [3, 0]);
});
