import assert from "node:assert/strict";
import { test } from "node:test";
import { arrived, wayOn } from "../src/lib/pass-over.ts";

void test("the step a form was sent from is passed over once it's done, and not before", () => {
  assert.deepEqual(arrived({ leaving: "a", passed: [] }, true), {
    leaving: null,
    passed: ["a"],
  });
  assert.deepEqual(arrived({ leaving: "b", passed: ["a"] }, true).passed, [
    "a",
    "b",
  ]);
  // Refused: the page it comes back to has the words in it, and the one before may be wanted.
  assert.deepEqual(arrived({ leaving: "a", passed: [] }, false), {
    leaving: null,
    passed: [],
  });
  assert.deepEqual(arrived({ leaving: null, passed: ["a"] }, true).passed, [
    "a",
  ]);
});

void test("landing on one goes on the way the reader was going", () => {
  const passed = ["a", "b"];
  const step = (key: string, index: number) => ({ key, index });
  assert.equal(wayOn(passed, step("b", 2), step("c", 3)), "back");
  assert.equal(wayOn(passed, step("a", 1), step("list", 0)), "forward");
  assert.equal(wayOn(passed, step("c", 3), step("a", 1)), null);
  assert.equal(wayOn(passed, step("b", 2), step("b", 2)), null);
});
