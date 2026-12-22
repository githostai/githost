import assert from "node:assert/strict";
import { test } from "node:test";
import { knownZone } from "../src/known-zone.ts";

void test("a zone is taken only when the runtime knows it", () => {
  assert.equal(knownZone("America/Los_Angeles"), "America/Los_Angeles");
  assert.equal(knownZone("UTC"), "UTC");
  assert.equal(knownZone("Mars/Olympus"), undefined);
  assert.equal(knownZone("<script>"), undefined);
  assert.equal(knownZone(""), undefined);
  assert.equal(knownZone(undefined), undefined);
});
