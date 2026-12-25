import assert from "node:assert/strict";
import { test } from "node:test";
import { askedBy, type Blocker, blockerChecks } from "../src/lib/collab.ts";

const waits = (hint: string): Blocker => ({
  rule: "required_status_checks",
  reason: "checks pending",
  hint,
  scope: "pull",
});

void test("a blocker's checks are named alone, and whose rule asks is said apart (githost#1047)", () => {
  const one = waits("waiting for required checks at 16c3d06: test, lint");
  assert.deepEqual(blockerChecks(one), ["test", "lint"]);
  assert.equal(askedBy(one), "");
  const both = waits(`${one.hint} (asked by the rules for main and **)`);
  assert.deepEqual(blockerChecks(both), ["test", "lint"]);
  assert.equal(askedBy(both), "Asked by the rules for main and **.");
  const failed = waits(
    "required checks failed at 16c3d06: test (macos); fix and push (asked by the rule for v(1)/*)",
  );
  assert.deepEqual(blockerChecks(failed), ["test (macos)"]);
  assert.equal(askedBy(failed), "Asked by the rule for v(1)/*.");
});
