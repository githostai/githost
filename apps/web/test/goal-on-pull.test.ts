import assert from "node:assert/strict";
import { test } from "node:test";
import { goalOnPull } from "../src/lib/goal-on-pull.ts";

type View = Parameters<typeof goalOnPull>[0];
const ME = 101;
const ORIGIN = "https://githost.example";
const open = { repo: "sam/boats", number: 12, merged: false };
const merged = { ...open, merged: true };

const done: View = {
  goal: null,
  met: { sentence: "Boats have names in their addresses", issue: null },
  mayCall: true,
  lastCall: {
    verdict: "done",
    reason: "Merged sam/boats#12.",
    evidence: [{ kind: "pull_request", ref: "sam/boats#12" }],
    overrules: null,
    pull: { what: "merged", repo: "sam/boats", number: 12, at: 5 },
    seq: 3,
    by: ME,
    at: 6,
    version: 2,
  },
};

void test("a merge that was their Done says so, with the goal it answered", () => {
  assert.deepEqual(goalOnPull(done, ME, merged, ORIGIN), {
    kind: "told",
    sentence: "Boats have names in their addresses",
    version: 2,
    mayCall: true,
  });
});

void test("and says nothing once that isn't what stands", () => {
  const { lastCall } = done;
  assert.ok(lastCall?.pull !== undefined);
  const { pull } = lastCall;
  const { pull: _pressed, ...pressed } = lastCall;
  for (const view of [
    // They pressed Done themselves, or somebody else merged it.
    { ...done, lastCall: pressed },
    { ...done, lastCall: { ...lastCall, by: ME + 1 } },
    // It answered with another pull request, or was sent back since.
    { ...done, lastCall: { ...lastCall, pull: { ...pull, number: 13 } } },
    { ...done, lastCall: { ...lastCall, verdict: "not_yet" as const } },
    { ...done, lastCall: null, met: null },
  ])
    assert.equal(goalOnPull(view, ME, merged, ORIGIN), null);
});

void test("before the merge, it tells the agent only where auth will take it as Done", () => {
  const says: View = {
    met: null,
    lastCall: null,
    mayCall: true,
    goal: {
      sentence: "Boats have names in their addresses",
      body: "",
      issue: null,
      state: "says_done",
      stateAt: 2,
      setBy: ME,
      setAt: 1,
      version: 2,
      claim: {
        at: 2,
        evidence: [{ kind: "pull_request", ref: "sam/boats#12" }],
      },
      started: true,
      heard: null,
    },
  };
  assert.deepEqual(goalOnPull(says, ME, open, ORIGIN), { kind: "tells" });
  assert.equal(goalOnPull(says, ME + 1, open, ORIGIN), null);
  assert.equal(goalOnPull(says, ME, { ...open, number: 13 }, ORIGIN), null);
  assert.equal(goalOnPull(done, ME, open, ORIGIN), null);
});
