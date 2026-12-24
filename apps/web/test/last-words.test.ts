// lib/account/last-words.ts: when an agent's page shows the last thing it said in its session.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Under } from "../src/lib/account/answers.ts";
import {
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
const none = new Map<string, Under>();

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

void test("its last words show where they're newer than its status, and nowhere twice", () => {
  assert.deepEqual(wordsToShow(said(), 200, { at: 50 }, none), said());
  // It never said a status: they're all there is.
  assert.deepEqual(wordsToShow(said(), 200, null, none), said());
  assert.equal(wordsToShow(said(), 200, { at: 195 }, none), null);
  assert.equal(wordsToShow(said(), null, { at: 50 }, none), null);
  assert.equal(wordsToShow(undefined, 200, { at: 50 }, none), null);
  const under = (from: number) =>
    new Map<string, Under>([
      [
        "m1",
        {
          kind: "said",
          session: "s1",
          words: [{ text: "x", cut: false, at: 190, from }],
          more: false,
        },
      ],
    ]);
  assert.equal(wordsToShow(said(), 200, { at: 50 }, under(40)), null);
  assert.deepEqual(wordsToShow(said(), 200, { at: 50 }, under(8)), said());
});

void test("long ones show their beginning, to the end of a line or a word", () => {
  const show = (text: string) => wordsToShow(said({ text }), 200, null, none);
  const lines = `${"a ".repeat(120)}\n\n${"b ".repeat(300)}`;
  assert.deepEqual(
    show(lines),
    said({ text: "a ".repeat(120).trim(), cut: true }),
  );
  const one = show("word ".repeat(200));
  assert.equal(one?.cut, true);
  assert.match(one.text, /word$/);
  assert.equal(show("x".repeat(900))?.text.length, 500);
});

void test("a page drawn just as it stopped reads itself again once its last lines have had time to come", () => {
  assert.equal(settledBy(null, 1_000), null);
  assert.equal(settledBy(1_000, 2_000), 36_000);
  assert.equal(settledBy(1_000, 32_000), null);
});
