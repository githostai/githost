import assert from "node:assert/strict";
import { test } from "node:test";
import { arrived, type Steps, wayOn } from "../src/lib/pass-over.ts";

const ISSUE = "/acme/web/issues/4";
const leaving = (step: string, passed: string[] = []): Steps => ({
  leaving: { step, path: ISSUE },
  passed,
});

void test("the step a comment was sent from is passed over once the comment is posted, and not before", () => {
  assert.deepEqual(arrived(leaving("a"), ISSUE, true), {
    leaving: null,
    passed: ["a"],
  });
  assert.deepEqual(arrived(leaving("b", ["a"]), ISSUE, true).passed, [
    "a",
    "b",
  ]);
  // Refused, or gone elsewhere before it answered, or a new issue, whose form somebody may want again.
  assert.deepEqual(arrived(leaving("a"), ISSUE, false).passed, []);
  assert.deepEqual(arrived(leaving("a"), "/acme/web", true).passed, []);
  assert.equal(arrived(leaving("a"), "/acme/web", true).leaving, null);
});

void test("landing on one goes on the way the reader was going", () => {
  const passed = ["a", "b"];
  const step = (key: string, index: number) => ({ key, index });
  assert.equal(wayOn(passed, step("b", 2), step("c", 3)), "back");
  assert.equal(wayOn(passed, step("a", 1), step("list", 0)), "forward");
  assert.equal(wayOn(passed, step("c", 3), step("a", 1)), null);
  assert.equal(wayOn(passed, step("b", 2), step("b", 2)), null);
});
