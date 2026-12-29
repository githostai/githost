// What came of a request, in Home's words, by how its agent stands (githost#1130).
import assert from "node:assert/strict";
import test from "node:test";
import { STANDINGS, type Stands } from "@githost/lib/standing";
import { CAME, cameOf, endedWithout } from "../src/lib/came-of.ts";

const stands = (over: Partial<Stands<string>>): Stands<string> => ({
  is: "working",
  since: 0,
  need: null,
  who: null,
  cause: null,
  until: null,
  waits: null,
  teamWorks: null,
  unread: false,
  ...over,
});

void test("never says that it's done: only its asker does", () => {
  for (const is of STANDINGS)
    assert.notEqual(cameOf(stands({ is }), "mara", null)?.came, "done", is);
  assert.equal(cameOf(stands({ is: "says-done" }), "mara", null), CAME.check);
});

void test("says whose move it is", () => {
  const asking = stands({ is: "asking", who: "Mara" });
  assert.equal(cameOf(asking, "mara", null), CAME.asks);
  assert.deepEqual(cameOf(asking, "jo", null)?.came, "going");
  assert.equal(
    cameOf(stands({ is: "waiting", who: "mara" }), "mara", null),
    CAME.waits,
  );
  assert.equal(
    cameOf(stands({ is: "goal-not-done" }), "mara", null),
    CAME.leftOff,
  );
  assert.equal(
    cameOf(stands({ is: "goal-not-done", teamWorks: true }), "mara", null),
    CAME.teamWorks,
  );
  assert.equal(
    cameOf(stands({ is: "stuck", cause: "budget" }), "mara", null),
    CAME.budget,
  );
});

void test("a start somebody called off is put aside, and one that failed isn't (githost#1156)", () => {
  assert.equal(
    cameOf(stands({ is: "didnt-start", cause: "called-off" }), "mara", null),
    CAME.calledOff,
  );
  assert.equal(
    cameOf(stands({ is: "didnt-start" }), "mara", null),
    CAME.unstarted,
  );
});

void test("at rest since before it was asked, it hasn't begun", () => {
  const resting = stands({ is: "resting", since: 5 });
  assert.equal(cameOf(resting, "mara", 9), CAME.unbegun);
  // At work on what it was asked before, with this unread: "Still being worked on" isn't so.
  const working = stands({ is: "working" });
  assert.equal(cameOf({ ...working, unread: true }, "mara", 9), CAME.unbegun);
  assert.equal(cameOf(working, "mara", 9), CAME.going);
  // Started on it, it's about to read it.
  assert.equal(cameOf(stands({ is: "starting" }), "mara", 9), CAME.going);
  assert.equal(cameOf(resting, "mara", 3)?.says, "Resting");
});

void test("says nothing where nobody knows how it stands", () => {
  assert.equal(cameOf(null, "mara", null), null);
});

void test("what the reader ended themself isn't told as something gone wrong", () => {
  assert.deepEqual(endedWithout("replaced", false, true), {
    came: "aside",
    says: "You gave the agent another job",
  });
  assert.equal(
    endedWithout("taken-away", true, true).says,
    "You took the job back",
  );
  assert.deepEqual(endedWithout("retired", false, true), {
    came: "aside",
    says: "You retired the agent",
  });
  assert.equal(endedWithout("retired", false).came, "stopped");
});

void test("one said to be done that nobody looked at isn't called not done", () => {
  assert.match(endedWithout("replaced", false).says, /^Not done/);
  for (const ended of ["replaced", "retired"] as const)
    assert.match(endedWithout(ended, true).says, /^The agent said it was done/);
});
