import assert from "node:assert/strict";
import { test } from "node:test";
import { isStale } from "../src/lib/went-back.ts";

void test("a page kept in memory is read again only after a change made since it was shown", () => {
  assert.equal(isStale(1000, "1001"), true);
  // Shown after the change, or at it: it has it already.
  assert.equal(isStale(1000, "1000"), false);
  assert.equal(isStale(1000, "999"), false);
  assert.equal(isStale(1000, null), false);
  assert.equal(isStale(1000, "never"), false);
});
