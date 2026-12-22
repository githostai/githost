import assert from "node:assert/strict";
import { test } from "node:test";
import { saidOf } from "../src/failure.ts";

void test("a run that used up its CPU is said to have run, and how much it had", () => {
  assert.equal(
    saidOf(new Error("Worker exceeded CPU time limit."), 200),
    "used more than its 200 ms of CPU",
  );
});

void test("anything else keeps the runtime's words", () => {
  assert.equal(
    saidOf(new Error("the runtime answered 500"), 50),
    "couldn't run: the runtime answered 500",
  );
});
