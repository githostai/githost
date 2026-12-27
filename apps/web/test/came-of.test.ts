// What came of a request, in Home's words, by how its agent stands (githost#1130).
import assert from "node:assert/strict";
import test from "node:test";
import { STANDINGS, type Stands } from "@githost/lib/standing";
import { CAME, cameOf } from "../src/lib/came-of.ts";

const stands = (over: Partial<Stands<string>>): Stands<string> => ({
  is: "working",
  since: 0,
  need: null,
  who: null,
  cause: null,
  until: null,
  waits: null,
  ...over,
});

void test("never says that it's done: only its asker does", () => {
  for (const is of STANDINGS)
    assert.notEqual(cameOf(stands({ is }), "mara")?.came, "done", is);
  assert.equal(cameOf(stands({ is: "says-done" }), "mara"), CAME.check);
});

void test("says whose move it is", () => {
  const asking = stands({ is: "asking", who: "Mara" });
  assert.equal(cameOf(asking, "mara"), CAME.asks);
  assert.deepEqual(cameOf(asking, "jo")?.came, "going");
  assert.equal(
    cameOf(stands({ is: "waiting", who: "mara" }), "mara"),
    CAME.waits,
  );
  assert.equal(cameOf(stands({ is: "goal-not-done" }), "mara"), CAME.leftOff);
  assert.equal(
    cameOf(stands({ is: "stuck", cause: "budget" }), "mara"),
    CAME.budget,
  );
});

void test("says nothing where nobody knows how it stands", () => {
  assert.equal(cameOf(null, "mara"), null);
});
