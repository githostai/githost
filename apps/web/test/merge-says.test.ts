// The merge box says what githost knows, and never sounds like a verdict on the work (githost#1099).
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeSays, saidYes, testedBy } from "../src/lib/merge-says.ts";

const on = (tested: Parameters<typeof mergeSays>[0]["tested"], more = {}) =>
  mergeSays({ tested, approved: false, clean: true, base: "main", ...more });

void test("with no checks and no approval, it says that nothing has tested it and who judges it, and isn't green", () => {
  assert.equal(testedBy([], []), "none");
  assert.equal(
    on("none"),
    "No conflicts with main. No checks ran, so nothing has tested it. Whether the work is right is for you to judge.",
  );
  assert.equal(saidYes("none", false), false);
});

void test("checks that passed are said and are green, and still aren't a verdict on the work", () => {
  assert.equal(
    testedBy([{ name: "gate", conclusion: "success" }], []),
    "passed",
  );
  assert.equal(testedBy([], [{ state: "success" }]), "passed");
  assert.equal(
    on("passed"),
    "No conflicts with main, and its checks passed. Whether the work is right is for you to judge.",
  );
  assert.equal(saidYes("passed", false), true);
});

void test("githost's own note of overlapping work isn't a test, and a skipped check doesn't pass", () => {
  assert.equal(
    testedBy([{ name: "overlaps", conclusion: "success" }], []),
    "none",
  );
  assert.equal(
    testedBy([{ name: "gate", conclusion: "skipped" }], []),
    "quiet",
  );
  assert.equal(
    on("quiet"),
    "No conflicts with main. Whether the work is right is for you to judge.",
  );
});

void test("somebody who may not read the checks isn't told that none ran", () => {
  assert.equal(testedBy(null, []), "unread");
  assert.doesNotMatch(on("unread"), /check/);
});

void test("once somebody has approved it, the judging isn't handed to the reader again", () => {
  assert.equal(
    on("passed", { approved: true }),
    "No conflicts with main, and its checks passed.",
  );
  assert.equal(saidYes("none", true), true);
});
