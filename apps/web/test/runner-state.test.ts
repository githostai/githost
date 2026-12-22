// How a computer that runs agents stands, as its row and its page say it (lib/runner-state.ts runnerState).
import assert from "node:assert/strict";
import { test } from "node:test";
import { CANNOT_START } from "@githost/lib/cannot-start";
import { BY_KIND } from "../src/components/states.ts";
import { runnerState } from "../src/lib/runner-state.ts";

const up = { online: true, cannotStart: null, claudeSignedIn: true };

void test("what stops every agent comes before what may, and before being full", () => {
  assert.equal(runnerState(up), "online");
  assert.equal(runnerState(up, true), "full");
  assert.equal(
    runnerState({ ...up, claudeSignedIn: false }, true),
    "no-sign-in",
  );
  assert.equal(
    runnerState(
      { ...up, claudeSignedIn: false, cannotStart: "not-trusted" },
      true,
    ),
    "not-trusted",
  );
});

void test("one that's off is only off, whatever it said last", () => {
  assert.equal(
    runnerState({
      online: false,
      cannotStart: "claude-missing",
      claudeSignedIn: false,
    }),
    "offline",
  );
});

void test("one that hasn't said whether anybody is signed in is ready", () => {
  assert.equal(runnerState({ ...up, claudeSignedIn: null }), "online");
});

void test("each thing that stops a start has a badge of its own words", () => {
  for (const c of CANNOT_START)
    assert.notEqual(BY_KIND.runner[c]?.word, undefined, c);
});
