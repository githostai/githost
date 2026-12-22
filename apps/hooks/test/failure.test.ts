import assert from "node:assert/strict";
import { test } from "node:test";
import { saidOf } from "../src/failure.ts";

void test("a run that used up its CPU is said to have run, and how much it had", () => {
  assert.equal(
    saidOf(new Error("Worker exceeded CPU time limit."), 200),
    "used more than 200 ms of CPU",
  );
});

void test("a run that used too much memory says so", () => {
  assert.equal(
    saidOf(new Error("Worker exceeded memory limit."), 50),
    "ran out of memory, at 128 MB",
  );
});

void test("anything else keeps the runtime's words", () => {
  assert.equal(
    saidOf(new Error("the runtime answered 500."), 50),
    "couldn't run: the runtime answered 500",
  );
});
