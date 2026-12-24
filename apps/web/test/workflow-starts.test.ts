// What a workflow's page says before its first run (lib/ci/starts.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { noRuns } from "../src/lib/ci/starts.ts";

const wf = (on_events: boolean, called: boolean, can_start = true) => ({
  can_start,
  on_events,
  called,
  off: null,
});

void test("noRuns: one that's off says so, whatever its file asks for", () => {
  const off = { ...wf(true, false), off: "by hand" as const };
  assert.equal(noRuns(off, false).text, "It's off, so nothing starts it.");
  assert.match(
    noRuns({ ...off, called: true }, false).text,
    /only when another workflow calls it/,
  );
});

void test("noRuns: a workflow only other workflows start isn't said to run on events", () => {
  const { title, text } = noRuns(wf(false, true), false);
  assert.equal(title, "No runs of its own");
  assert.match(text, /^Other workflows start this one/);
  assert.doesNotMatch(text, /events in its file/);
});

void test("noRuns: says each way one that starts by itself can", () => {
  const says = (...a: Parameters<typeof noRuns>) => noRuns(...a).text;
  assert.equal(
    says(wf(true, false), false),
    "It runs on the events in its file.",
  );
  assert.equal(
    says(wf(true, false), true),
    "Run it with the button above, or wait for the events in its file.",
  );
  assert.equal(says(wf(false, false), true), "Run it with the button above.");
  assert.equal(
    says(wf(false, false), false),
    "It runs when somebody with write access starts it.",
  );
  assert.match(says(wf(true, true), false), /When another workflow calls it/);
  assert.match(says(wf(false, false, false), false), /^It can't run/);
});
