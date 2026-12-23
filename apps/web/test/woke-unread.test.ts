import assert from "node:assert/strict";
import { test } from "node:test";
import { wokeUnread } from "../src/lib/account/woke-unread.ts";

const MIN = 60_000;
/** Woken at 0, asleep again 41 seconds after, and woken next at 2 minutes. */
const slept = {
  state: "asleep",
  since: 41_000,
  wakeRefused: null,
  waitsUntil: null,
  wakeAgainAt: 2 * MIN,
  wokenAt: 0,
} as const;

void test("asleep again after a wake that took nothing, it's known until githost has had time to try next", () => {
  assert.equal(wokeUnread(slept, MIN), 2 * MIN);
  assert.equal(wokeUnread(slept, 2 * MIN + 30_000), 2 * MIN);
  assert.equal(wokeUnread(slept, 4 * MIN), null);
});

void test("any other sleep isn't one", () => {
  for (const other of [
    // Something took its messages, or it's the last try.
    { wakeAgainAt: null },
    // Still on its way up.
    { since: -1 },
    { state: "running" },
    // Refused, or waiting on a limit: that's what's said.
    { wakeRefused: "failed: no container" },
    { waitsUntil: 9 * MIN },
    // Last woken long before the wake this next try follows, which came to nothing by itself.
    { wokenAt: -60 * MIN },
    { wokenAt: null },
  ] as const)
    assert.equal(wokeUnread({ ...slept, ...other }, MIN), null);
});
