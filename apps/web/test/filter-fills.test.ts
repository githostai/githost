// A filtered view's new item takes the one value each qualifier names (lib/projects/filter-fills.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fillsOf, type FilterTerm } from "../src/lib/projects/filter-fills.ts";

type Qualifier = Extract<FilterTerm, { kind: "qualifier" }>;
const q = (name: string, values: string[], negate = false): Qualifier => ({
  kind: "qualifier",
  name,
  raw: `${negate ? "-" : ""}${name}:${values.join(",")}`,
  values,
  negate,
});
const opt = (id: string, name: string) => ({
  id,
  name,
  color: "GRAY" as const,
  description: "",
});
const fields = [
  {
    fieldId: 1,
    name: "Status",
    dataType: "SINGLE_SELECT" as const,
    options: [opt("o1", "Todo"), opt("o2", "In Progress")],
    iteration: null,
  },
  {
    fieldId: 2,
    name: "Sprint",
    dataType: "ITERATION" as const,
    options: [],
    iteration: {
      startDay: 1,
      duration: 7,
      iterations: [
        { id: "i2", title: "Sprint 2", startDate: "2026-12-21", duration: 7 },
        { id: "i1", title: "Sprint 1", startDate: "2026-12-14", duration: 7 },
      ],
    },
  },
  {
    fieldId: 3,
    name: "Estimate",
    dataType: "NUMBER" as const,
    options: [],
    iteration: null,
  },
  {
    fieldId: 4,
    name: "Target date",
    dataType: "DATE" as const,
    options: [],
    iteration: null,
  },
  {
    fieldId: 5,
    name: "Labels",
    dataType: "LABELS" as const,
    options: [],
    iteration: null,
  },
];
const now = Date.parse("2026-12-18T12:00:00Z");

void test("a qualifier naming one value of a Project field fills it", () => {
  assert.deepEqual(
    fillsOf(
      [
        q("status", ["todo"]),
        q("sprint", ["@current"]),
        q("estimate", ["3"]),
        q("target-date", ["@today"]),
      ],
      fields,
      [],
      now,
    ),
    [
      { fieldId: 1, key: "o1" },
      { fieldId: 2, key: "i1" },
      { fieldId: 3, key: "n:3" },
      { fieldId: 4, key: "d:2026-12-18" },
    ],
  );
  assert.deepEqual(fillsOf([q("sprint", ["@next"])], fields, [], now), [
    { fieldId: 2, key: "i2" },
  ]);
  assert.deepEqual(fillsOf([q("sprint", ["Sprint 2"])], fields, [], now), [
    { fieldId: 2, key: "i2" },
  ]);
});

void test("what says what an item may be, not what it is, fills nothing", () => {
  for (const t of [
    q("status", ["Todo"], true),
    q("status", ["Todo", "In Progress"]),
    q("estimate", [">3"]),
    q("estimate", ["1..5"]),
    q("status", ["To*"]),
    q("status", ["Nope"]),
    q("label", ["bug"]),
    q("no", ["status"]),
    q("sprint", ["@previous"]),
  ])
    assert.deepEqual(fillsOf([t], fields, [], now), [], t.raw);
  assert.deepEqual(
    fillsOf([{ kind: "word", word: "todo", negate: false }], fields, [], now),
    [],
  );
});

void test("a field named twice fills nothing, and the column's value wins", () => {
  assert.deepEqual(
    fillsOf(
      [q("status", ["Todo"]), q("status", ["In Progress"])],
      fields,
      [],
      now,
    ),
    [],
  );
  assert.deepEqual(
    fillsOf(
      [q("status", ["Todo"]), q("estimate", ["2"])],
      fields,
      [{ fieldId: 1, key: "o2" }],
      now,
    ),
    [{ fieldId: 3, key: "n:2" }],
  );
});
