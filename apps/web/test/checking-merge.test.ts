import assert from "node:assert/strict";
import { test } from "node:test";
import { checkingMerge } from "../src/lib/checking-merge.ts";

const checking = {
  rule: "unknown",
  reason: "checking mergeability",
  hint: "githost is working out whether head 24006dae merges cleanly into main",
  scope: "pull",
} as const;
const open = {
  state: "open",
  merged: false,
  draft: false,
  merge_blockers: [checking],
} as const;

void test("a pull request githost hasn't looked at yet is being checked", () => {
  assert.equal(checkingMerge({ ...open, merge_blockers: [checking] }), true);
});

void test("one that can't be worked out isn't: it stands until the next push", () => {
  assert.equal(
    checkingMerge({
      ...open,
      merge_blockers: [checking],
      mergeability: { merge: { state: "unavailable", conflicts: null } },
    }),
    false,
  );
});

void test("nor is one with an answer, a draft, or one that's closed", () => {
  assert.equal(checkingMerge({ ...open, merge_blockers: [] }), false);
  const said = { ...open, merge_blockers: [checking] };
  assert.equal(checkingMerge({ ...said, draft: true }), false);
  assert.equal(checkingMerge({ ...said, state: "closed" }), false);
});
