// What a list's ticked rows send to Add to a project (lib/projects/picked.ts): the list to go back to,
// only this repository's issues or pull requests, and each number once.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addedSaid,
  backOf,
  numbersOf,
  projectLinkOf,
  quotedIn,
} from "../src/lib/projects/picked.ts";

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

void test("what was added says exactly: how many, and by number those already in it or not found", () => {
  assert.equal(
    addedSaid(2, [], [], "Harbor triage", false),
    "Added 2 issues to “Harbor triage”.",
  );
  assert.equal(
    addedSaid(1, [6], [], "Harbor triage", false),
    "Added 1 issue to “Harbor triage”; #6 was already in it.",
  );
  assert.equal(
    addedSaid(1, [6, 7], [9], "Harbor triage", true),
    "Added 1 pull request to “Harbor triage”; #6 and #7 were already in it; #9 couldn't be found.",
  );
  assert.equal(
    addedSaid(0, [3, 4, 5], [], "Harbor triage", false),
    "Nothing was added to “Harbor triage”: #3, #4 and #5 were already in it.",
  );
});

void test("the note links only a Project's own address, around its quoted name", () => {
  assert.equal(projectLinkOf("/orgs/rhea/projects/5"), "/orgs/rhea/projects/5");
  for (const raw of [
    null,
    "",
    "https://x.example/orgs/a/projects/1",
    "//x/orgs/a/projects/1",
    "/orgs/a/projects/1?x",
    "/orgs/a/b/projects/1",
  ])
    assert.equal(projectLinkOf(raw), undefined, String(raw));
  assert.deepEqual(
    quotedIn("Added 2 issues to “Harbor triage”; #6 was already in it."),
    {
      before: "Added 2 issues to ",
      name: "Harbor triage",
      after: "; #6 was already in it.",
    },
  );
  assert.equal(quotedIn("Nothing quoted."), undefined);
});
