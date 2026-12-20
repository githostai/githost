// What a list's ticked rows send to Add to a project (lib/projects/picked.ts): the list to go back to,
// only this repository's issues or pull requests, and each number once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { backOf, numbersOf } from "../src/lib/projects/picked.ts";

void test("back: this repository's issues or pull requests, with their filters, without an old word", () => {
  assert.equal(
    backOf("/rhea/harbor", "/rhea/harbor/issues"),
    "/rhea/harbor/issues",
  );
  assert.equal(
    backOf(
      "/rhea/harbor",
      "/rhea/harbor/pulls?state=closed&done=Added&failed=x",
    ),
    "/rhea/harbor/pulls?state=closed",
  );
  assert.equal(
    backOf("/rhea/harbor", "/Rhea/Harbor/issues?label=bug"),
    "/Rhea/Harbor/issues?label=bug",
  );
});

void test("back: anywhere else is this repository's issues", () => {
  for (const raw of [
    "",
    "https://evil.example/rhea/harbor/issues",
    "//evil.example/x",
    "/rhea/other/issues",
    "/rhea/harbor/issues/4",
    "/rhea/harbor/settings",
  ])
    assert.equal(backOf("/rhea/harbor", raw), "/rhea/harbor/issues", raw);
});

void test("numbers: each once, in order, only whole ones, at most 50", () => {
  assert.deepEqual(
    numbersOf(["3", "1", "3", "0", "-2", "x", "1.5", "07", "12"]),
    [3, 1, 12],
  );
  assert.equal(
    numbersOf(Array.from({ length: 80 }, (_, i) => String(i + 1))).length,
    50,
  );
});
