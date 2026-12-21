import { test } from "node:test";
import assert from "node:assert/strict";
import type { FieldVal, GridRow } from "@githost/repo/projects";
import { csvOf, fileName, quoted } from "../src/lib/projects/view-csv.ts";

const field = (
  fieldId: number,
  name: string,
  dataType: FieldVal["dataType"],
  more: Partial<FieldVal> = {},
): FieldVal => ({
  fieldId,
  name,
  dataType,
  position: fieldId,
  options: [],
  iteration: null,
  createdAt: 0,
  updatedAt: 0,
  ...more,
});

const row = (itemId: number, more: Partial<GridRow>): GridRow => ({
  itemId,
  position: itemId,
  type: "Issue",
  title: "",
  number: null,
  repo: null,
  state: "open",
  stateReason: null,
  merged: false,
  draft: false,
  blocked: false,
  issueType: null,
  assignees: [],
  labels: [],
  parent: null,
  subIssues: { total: 0, completed: 0 },
  milestone: null,
  linkedPulls: [],
  reviewers: [],
  updatedAt: 0,
  itemUpdatedAt: 0,
  values: [],
  ...more,
});

const fields = [
  field(1, "Title", "TITLE"),
  field(2, "Assignees", "ASSIGNEES"),
  field(3, "Status", "SINGLE_SELECT", {
    options: [
      { id: "a1", name: "In Progress", color: "YELLOW", description: "" },
    ],
  }),
  field(4, "Estimate", "NUMBER"),
  field(5, "Notes", "TEXT"),
  field(6, "Milestone", "MILESTONE"),
];

void test("a view's export is its title and address, then its visible fields in order, a row per item", () => {
  const rows = [
    row(1, {
      title: "Berth booking opens",
      number: 12,
      repo: { owner: "rhea", name: "harbor" },
      milestone: { title: "Spring berths", dueOn: "2027-03-01" },
      assignees: [
        { id: 1, login: "rhea", type: "User" },
        { id: 2, login: "ines", type: "User" },
      ],
      values: [
        { fieldId: 3, kind: "option", optionId: "a1" },
        { fieldId: 4, kind: "number", number: 2.5 },
        { fieldId: 5, kind: "text", text: 'Says "soon", again\nand again' },
      ],
    }),
    row(2, { type: "DraftIssue", title: "=HYPERLINK(1)", state: null }),
  ];
  const csv = csvOf(
    { fields, groups: [{ cells: [{ rows }] }] } as never,
    [5, 1, 3, 2, 4, 6, 99],
    "https://githost.example",
  );
  assert.equal(
    csv,
    "\uFEFF" +
      [
        "Title,URL,Notes,Status,Assignees,Estimate,Milestone",
        'Berth booking opens,https://githost.example/rhea/harbor/issues/12,"Says ""soon"", again\nand again",In Progress,"rhea, ines",2.5,Spring berths',
        "'=HYPERLINK(1),,,,,,",
      ].join("\r\n") +
      "\r\n",
  );
});

void test("a cell that would run as a formula starts with an apostrophe; a number stays one", () => {
  assert.equal(quoted("+1 more"), "'+1 more");
  assert.equal(quoted("@here"), "'@here");
  assert.equal(quoted("-cmd"), "'-cmd");
  assert.equal(quoted("-3"), "-3");
  assert.equal(quoted("- a list"), "- a list");
  assert.equal(quoted("a, b"), '"a, b"');
});

void test("the file is named for the Project and the view, with nothing a file system refuses", () => {
  assert.equal(
    fileName("Harbor / Winter - Board: east"),
    "Harbor Winter - Board east.csv",
  );
  assert.equal(fileName(" / "), "view.csv");
  assert.equal(fileName("x".repeat(200)).length, 124);
});
