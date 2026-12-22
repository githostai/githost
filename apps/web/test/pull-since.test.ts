// lib/pull-since.ts: what a reviewer is told became of a pull request since they read it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pullSince } from "../src/lib/pull-since.ts";

const at = {
  from: "a".repeat(40),
  to: "b".repeat(40),
  onto: "main",
  commits: 1,
  same: false,
};

void test("a rebase that changed nothing says so, and one that did says what's left out", () => {
  const rebased = { rewritten: true, moved: true, carried: true };
  assert.deepEqual(pullSince(rebased, { ...at, same: true }), {
    lead: "The changes in",
    rest: "are the same at aaaaaaaa and bbbbbbbb.",
    text: "The pull request was rebased onto main, and nothing else changed.",
  });
  assert.match(pullSince(rebased, at).text, /What main gained is left out/);
  assert.match(
    pullSince({ ...rebased, rewritten: false }, at).text,
    /had main merged into it\. What main gained is left out/,
  );
});

void test("where the two can't be told apart, it never says that anything is left out", () => {
  const unknown = { rewritten: true, moved: true, carried: false };
  const said = pullSince(unknown, at);
  assert.equal(said.lead, "Everything that differs in");
  assert.equal(
    pullSince(null, { ...at, commits: 2 }).text,
    "2 commits pushed.",
  );
  assert.match(said.text, /So this shows both\.$/);
  assert.match(
    pullSince({ rewritten: false, moved: false, carried: false }, at).text,
    /so both may be shown\.$/,
  );
  // Merged since, it's compared with the commit the branch was at: an id names no branch to a reader.
  assert.match(
    pullSince(unknown, { ...at, onto: "c".repeat(40) }).text,
    /what its base branch gained/,
  );
});
