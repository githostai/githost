// What an agent's own row tells its page of a word from whoever it answers to (lib/account/written.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Listing } from "@githost/repo/tenant";
import { writtenOf } from "../src/lib/account/written.ts";

const held: Listing.HeldGoal = {
  state: "idle",
  sentence: "The boats page has a picture of each boat",
  setBy: 7,
  setAt: 100,
  claim: null,
  lastCall: null,
  version: 1,
  idleSince: null,
};
const run: Listing.Listed["run"] = {
  state: "running",
  session: "a".repeat(20),
  since: 90,
  resting: null,
  cause: null,
  last: null,
};

void test("one that has just stopped isn't taken for written to before its row knows that its turn is over (githost#1155)", () => {
  assert.equal(writtenOf({ held, run }), null);
  const rests = { ...run, resting: 200 };
  // The row knows, and says since when it needs a word.
  assert.equal(
    writtenOf({ held: { ...held, idleSince: 200 }, run: rests }),
    null,
  );
  // It rests and needs none: somebody wrote.
  assert.deepEqual(writtenOf({ held, run: rests }), { at: null });
  assert.deepEqual(writtenOf({ held, run: { ...run, state: "asleep" } }), {
    at: null,
  });
  // When they did is enough by itself.
  assert.deepEqual(writtenOf({ held: { ...held, answeredAt: 150 }, run }), {
    at: 150,
  });
  assert.equal(writtenOf(null), null);
});
