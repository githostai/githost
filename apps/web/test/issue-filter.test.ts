// The issues list's filter box (lib/search/issue-filter.ts): a control rewrites only its own
// qualifier in what was typed, and a value with a space stays one token.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OWNS, qualifier, requalify } from "../src/lib/search/issue-filter.ts";

void test("a value with a space is quoted, one without is bare", () => {
  assert.equal(qualifier("label", "bug"), "label:bug");
  assert.equal(
    qualifier("milestone", "First light"),
    'milestone:"First light"',
  );
});

void test("the tabs swap is:open for is:closed and keep the words and other qualifiers", () => {
  assert.equal(
    requalify("tides is:open label:bug", {
      owns: OWNS.state,
      set: "is:closed",
    }),
    "tides label:bug is:closed",
  );
  assert.equal(
    requalify("state:closed tides", { owns: OWNS.state, set: undefined }),
    "tides",
  );
});

void test("a menu drops its quoted value and its no: form, and leaves -label: alone", () => {
  assert.equal(
    requalify('label:"good first" no:label -label:wontfix x', {
      owns: OWNS.label,
      set: "label:docs",
    }),
    "-label:wontfix x label:docs",
  );
  assert.equal(
    requalify("no:assignee no:milestone", {
      owns: OWNS.assignee,
      set: undefined,
    }),
    "no:milestone",
  );
});
