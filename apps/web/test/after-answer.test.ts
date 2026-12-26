// What somebody hears of an agent they've written back to, until it goes on (lib/account/after-answer.ts, githost#1089).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computerCalled,
  nextOf,
  nextWords,
  WAKING_MS,
} from "../src/lib/account/after-answer.ts";

void test("an answer starts its agent, unless its computer is off; only one that should have begun hasn't gone on", () => {
  assert.equal(nextOf(1_000, false, 2_000), "soon");
  assert.equal(nextOf(1_000, false, 1_000 + WAKING_MS), "late");
  // However long ago: nothing there can read it, and nothing is wrong.
  assert.equal(nextOf(1_000, true, 1_000 + 100 * WAKING_MS), "offline");
  assert.equal(
    nextWords("soon", computerCalled(null), false),
    "goes on by itself, unless its computer is off",
  );
  assert.equal(
    nextWords("late", computerCalled(null), false),
    "hasn't gone on yet",
  );
  // On githost's own machine there's no computer to look for.
  assert.equal(
    nextWords("soon", computerCalled(null), true),
    "goes on by itself",
  );
  assert.equal(
    nextWords("offline", computerCalled("cedar"), false),
    "goes on once its computer, cedar, is back",
  );
  assert.equal(
    nextWords("offline", computerCalled(null), false),
    "goes on once its computer is back",
  );
});
