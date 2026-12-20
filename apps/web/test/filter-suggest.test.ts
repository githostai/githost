// What the filter box suggests as a person types (lib/projects/filter-suggest.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FieldVal } from "@githost/repo/projects";
import {
  applied,
  filterWith,
  MAX_SUGGESTIONS,
  suggest,
  suggestFields,
  termOf,
} from "../src/lib/projects/filter-suggest.ts";

const field = (
  fieldId: number,
  name: string,
  dataType: FieldVal["dataType"],
  options: string[] = [],
): FieldVal => ({
  fieldId,
  name,
  dataType,
  position: fieldId,
  options: options.map((o, k) => ({
    id: "o" + String(k),
    name: o,
    color: "GRAY",
    description: "",
  })),
  iteration:
    dataType === "ITERATION"
      ? {
          startDay: 1,
          duration: 14,
          iterations: [
            {
              id: "i1",
              title: "Sprint 1",
              startDate: "2027-01-04",
              duration: 14,
            },
            {
              id: "i2",
              title: "Sprint 2",
              startDate: "2027-01-18",
              duration: 14,
            },
          ],
        }
      : null,
  createdAt: 0,
  updatedAt: 0,
});

const fields = suggestFields([
  field(1, "Title", "TITLE"),
  field(2, "Assignees", "ASSIGNEES"),
  field(3, "Status", "SINGLE_SELECT", ["Todo", "In Progress", "Done"]),
  field(4, "Sprint", "ITERATION"),
  field(5, "Target date", "DATE"),
  field(6, "Priority", "SINGLE_SELECT", ["P0", "P1"]),
]);
const labels = (text: string, caret = text.length): string[] =>
  suggest(text, caret, fields)?.items.map((i) => i.label) ?? [];

void test("a begun word offers the qualifiers and fields it starts", () => {
  assert.deepEqual(labels("st"), ["status:"]);
  assert.deepEqual(labels("ta"), ["target-date:"]);
  // Assignees is GitHub's `assignee:`, offered once; Title is a bare word's, never a qualifier.
  assert.deepEqual(labels("a"), ["assignee:", "author:"]);
  assert.deepEqual(labels("ti"), []);
  assert.deepEqual(labels(""), []);
  assert.deepEqual(labels("is:open "), []);
});

void test("past the colon, the values the qualifier takes", () => {
  assert.deepEqual(labels("status:"), ["Todo", "In Progress", "Done"]);
  assert.deepEqual(labels("status:in"), ["In Progress"]);
  assert.deepEqual(labels("is:"), [
    "open",
    "closed",
    "merged",
    "draft",
    "issue",
    "pr",
  ]);
  assert.deepEqual(labels("reason:n"), ["not planned"]);
  assert.deepEqual(labels("sprint:@"), ["@current", "@next", "@previous"]);
  assert.deepEqual(labels("sprint:s"), ["Sprint 1", "Sprint 2"]);
  assert.deepEqual(labels("no:pr"), ["priority"]);
  assert.deepEqual(labels("assignee:"), ["@me"]);
  // A select's option carries its color for its dot; nothing else does.
  const colors = (text: string) =>
    suggest(text, text.length, fields)?.items.map((i) => i.color);
  assert.deepEqual(colors("status:d"), ["GRAY"]);
  assert.deepEqual(colors("sprint:s"), [undefined, undefined]);
  assert.deepEqual(colors("st"), [undefined]);
  // What's typed whole offers nothing more.
  assert.deepEqual(labels("is:open"), []);
  assert.deepEqual(labels("label:"), []);
});

void test("a value replaces the word at the caret, quoted where it must be, with a list kept", () => {
  const at = (text: string, pick: string, caret = text.length) => {
    const s = suggest(text, caret, fields);
    const item = s?.items.find((i) => i.label === pick);
    assert.ok(s !== undefined && item !== undefined, pick);
    return applied(text, s, item);
  };
  assert.deepEqual(at("is:open st", "status:"), {
    text: "is:open status:",
    caret: 15,
  });
  assert.deepEqual(at("status:in", "In Progress"), {
    text: 'status:"In Progress" ',
    caret: 21,
  });
  assert.equal(at("-status:Todo,d", "Done").text, "-status:Todo,Done ");
  // The caret mid-text: the word it's in is replaced, and what follows stays.
  assert.equal(at("pri is:open", "priority:", 3).text, "priority: is:open");
  assert.equal(at("priority:p is:open", "P0", 10).text, "priority:P0 is:open");
});

void test("shows a few at once", () => {
  const many = suggestFields(
    Array.from({ length: 20 }, (_, k) =>
      field(10 + k, "Size " + String(k), "NUMBER"),
    ),
  );
  assert.equal(suggest("s", 1, many)?.items.length, MAX_SUGGESTIONS);
});

void test("a value clicked on a card adds its term once", () => {
  assert.equal(termOf("label", "bug"), "label:bug");
  assert.equal(termOf("status", "In Progress"), 'status:"In Progress"');
  assert.equal(filterWith(null, "label:bug"), "label:bug");
  assert.equal(filterWith(" is:open ", "label:bug"), "is:open label:bug");
  assert.equal(
    filterWith('status:"In Progress" is:open', 'status:"in progress"'),
    'status:"In Progress" is:open',
  );
});
