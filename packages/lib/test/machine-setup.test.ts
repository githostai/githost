import { deepStrictEqual, strictEqual } from "node:assert";
import { test } from "node:test";
import { machineSetupOf } from "../src/machine-setup.ts";

void test("a setup is read in the four states a machine says, and only what each has", () => {
  deepStrictEqual(machineSetupOf({ state: "cloning", why: "x" }), {
    state: "cloning",
  });
  deepStrictEqual(machineSetupOf({ state: "running", step: "features" }), {
    state: "running",
    step: "features",
  });
  deepStrictEqual(machineSetupOf({ state: "done" }), { state: "done" });
  const failed = {
    state: "failed",
    why: "postCreateCommand failed",
    log: "/l",
  };
  deepStrictEqual(machineSetupOf(failed), failed);
  // With any of them, that its image was missing, and never that it wasn't.
  const missing = { state: "done", imageMissing: true };
  deepStrictEqual(machineSetupOf(missing), missing);
  deepStrictEqual(machineSetupOf({ state: "done", imageMissing: false }), {
    state: "done",
  });
});

void test("anything else is none, and a machine's words are one short line", () => {
  for (const v of [
    null,
    "done",
    { state: "ready" },
    { state: "running" },
    { state: "failed", why: "x" },
  ])
    strictEqual(machineSetupOf(v), undefined, JSON.stringify(v));
  const long = {
    state: "failed",
    why: "a\n\u001b[2J" + "b".repeat(900),
    log: "",
  };
  const read = machineSetupOf(long);
  strictEqual(read?.state === "failed" && read.why.length, 500);
  strictEqual(read?.state === "failed" && read.why.startsWith("a [2J"), true);
});
