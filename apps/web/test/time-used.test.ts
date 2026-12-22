// What an agent used besides model calls, as the line under its spend says it (lib/account/time-used.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { timeUsedOf } from "../src/lib/account/time-used.ts";

const HOUR = 3_600_000;
const used = (machineMs: number, ciSeconds: number) => ({
  machineMs,
  ciSeconds,
});
const alone = (machineMs: number, ciSeconds: number) => ({
  ...used(machineMs, ciSeconds),
  own: used(machineMs, ciSeconds),
  since: null,
});

void test("an agent's machine and CI are each said where it used some", () => {
  assert.deepEqual(timeUsedOf(alone(9.2 * HOUR, 42 * 60)), {
    machine: "Machine up 9 hours",
    ci: "42 CI minutes",
    several: false,
    below: false,
    since: null,
  });
  // On a person's own computer: only the CI it set going.
  assert.equal(timeUsedOf(alone(0, 60))?.machine, null);
  assert.equal(timeUsedOf(alone(0, 60))?.ci, "1 CI minute");
  assert.equal(
    timeUsedOf(alone(1.5 * HOUR, 0))?.machine,
    "Machine up 90 minutes",
  );
  assert.equal(timeUsedOf(alone(1.5 * HOUR, 0))?.ci, null);
});

void test("nothing is said of none, nor of what githost couldn't tell", () => {
  assert.equal(timeUsedOf(alone(0, 0)), null);
  assert.equal(timeUsedOf(alone(20_000, 0)), null);
  assert.equal(timeUsedOf(undefined), null);
});

void test("a lead's says that agents below it are in it, and from when it's counted", () => {
  const line = timeUsedOf({
    ...used(1_240 * HOUR, 0),
    own: used(0, 0),
    since: 5,
  });
  assert.deepEqual(line, {
    machine: "Machines up 1,240 hours in all",
    ci: null,
    several: true,
    below: true,
    since: 5,
  });
  assert.equal(
    timeUsedOf({ ...used(HOUR, 120), own: used(HOUR, 60), since: null })?.below,
    true,
  );
});
