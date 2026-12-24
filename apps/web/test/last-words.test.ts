// lib/account/last-words.ts: when an agent's page shows the last thing it said in its session.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Under } from "../src/lib/account/answers.ts";
import {
  saidUnder,
  settledBy,
  stoppedSince,
  wordsToShow,
  type LastWords,
} from "../src/lib/account/last-words.ts";

const usage = (activity: "working" | "idle", activitySince: number) =>
  ({ activity, activitySince }) as Parameters<typeof stoppedSince>[0] extends
    | { usage: infer U }
    | undefined
    ? U
    : never;
type S = NonNullable<Parameters<typeof stoppedSince>[0]>;
const session = (over: Partial<S>): S => ({
  state: "running",
  since: 100,
  usage: usage("idle", 200),
  endedAt: null,
  asking: null,
  ...over,
});
const said = (over: Partial<LastWords> = {}): LastWords => ({
  session: "s1",
  text: "I've stopped there. The opening hours aren't published.",
  cut: false,
  at: 190,
  from: 40,
  ...over,
});

void test("an agent has stopped once its turn is over, asleep or up, and not while it's at work or asking", () => {
  assert.equal(stoppedSince(undefined), null);
  assert.equal(stoppedSince(session({})), 200);
  assert.equal(stoppedSince(session({ usage: usage("working", 200) })), null);
  // githost put it to sleep later than it stopped.
  assert.equal(stoppedSince(session({ state: "asleep", since: 900 })), 200);
  assert.equal(stoppedSince(session({ state: "asleep", usage: null })), 100);
  assert.equal(stoppedSince(session({ state: "ended", endedAt: 300 })), 300);
  assert.equal(stoppedSince(session({ state: "starting" })), null);
  assert.equal(
    stoppedSince(
      session({
        state: "asleep",
        asking: { for: "permission prompt", since: 150 },
      }),
    ),
    null,
  );
});

void test("its last words show where they're newer than its status, and it has stopped", () => {
  assert.deepEqual(wordsToShow(said(), 200, { at: 50 }), said());
  // It never said a status: they're all there is.
  assert.deepEqual(wordsToShow(said(), 200, null), said());
  assert.equal(wordsToShow(said(), 200, { at: 195 }), null);
  // githost then asked for its status: that one is part of the same ending, and one from before isn't (githost#1032).
  const asked = said({ remindedAt: 193 });
  assert.deepEqual(wordsToShow(asked, 200, { at: 195 }), asked);
  assert.equal(wordsToShow(asked, 200, { at: 192 }), null);
  assert.equal(wordsToShow(said(), null, { at: 50 }), null);
  assert.equal(wordsToShow(undefined, 200, { at: 50 }), null);
});

void test("its last words are under a message where that's what the message's answer has", () => {
  const under = (from: number, session = "s1"): Under => ({
    kind: "said",
    session,
    words: [{ text: "x", cut: false, at: 190, from }],
    more: false,
  });
  assert.equal(saidUnder(said(), under(40)), true);
  assert.equal(saidUnder(said(), under(8)), false);
  assert.equal(saidUnder(said(), under(40, "s2")), false);
  assert.equal(saidUnder(said(), { kind: "silent", session: "s1" }), false);
  assert.equal(saidUnder(said(), undefined), false);
});

void test("a page drawn just as it stopped reads itself again once its last lines have had time to come", () => {
  assert.equal(settledBy(null, 1_000), null);
  assert.equal(settledBy(1_000, 2_000), 36_000);
  assert.equal(settledBy(1_000, 32_000), null);
});
