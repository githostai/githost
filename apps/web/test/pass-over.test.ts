import assert from "node:assert/strict";
import { test } from "node:test";
import { arrived, wayOn } from "../src/lib/pass-over.ts";

void test("the step a form was sent from is passed over once it's done, and not before", () => {
  assert.deepEqual(arrived({ leaving: "a", passed: [] }, "z", true), {
    leaving: null,
    passed: ["a"],
  });
  assert.deepEqual(arrived({ leaving: "b", passed: ["a"] }, "z", true).passed, [
    "a",
    "b",
  ]);
  // Refused: the page it comes back to has the words in it, and the one before may be wanted.
  assert.deepEqual(arrived({ leaving: "a", passed: [] }, "z", false), {
    leaving: null,
    passed: [],
  });
  // Answered in its own place: it's the page they're on.
  assert.deepEqual(arrived({ leaving: "a", passed: [] }, "a", true).passed, []);
  assert.deepEqual(
    arrived({ leaving: null, passed: ["a"] }, "z", true).passed,
    ["a"],
  );
});

void test("landing on one goes on the way the reader was going", () => {
  const passed = ["a", "b"];
  const step = (key: string, index: number) => ({ key, index });
  assert.equal(wayOn(passed, step("b", 2), step("c", 3)), "back");
  assert.equal(wayOn(passed, step("a", 1), step("list", 0)), "forward");
  assert.equal(wayOn(passed, step("c", 3), step("a", 1)), null);
  assert.equal(wayOn(passed, step("b", 2), step("b", 2)), null);
});
