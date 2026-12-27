// What the viewer has answered, or put away, waits on them no more in the tree and in "Agents it started", before the
// agent has read it (githost#981).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  answeredOf,
  askedBy,
  onceAnswered,
} from "../src/lib/account/asked-there.ts";

const VIEWER = 7;
type Row = Parameters<typeof answeredOf>[0];
const row = (
  asks: Partial<NonNullable<Row["asks"]>>,
  message: string | null = null,
): Row => ({
  accountId: 90,
  asks: {
    account: VIEWER,
    at: 100,
    on: "message",
    repoId: null,
    thing: null,
    machine: null,
    machineName: null,
    ...asks,
  },
  withMe: {
    chain: [],
    last: null,
    next: null,
    asked:
      message === null ? null : { id: message, at: 100, text: "?", cut: false },
  },
});
const inComment = row({ on: "mention", repoId: 3, thing: "issue/12" });
const NOTHING = { asked: [], answered: new Map<string, number>() };
const over = (at: number) => ({
  ...NOTHING,
  asked: [
    {
      repoId: 3,
      type: "Issue" as const,
      number: 12,
      mentions: [],
      over: { at, answered: true },
    },
  ],
});

void test("a question in a message is answered once the viewer's Inbox says so", () => {
  const asked = row({}, "m1");
  assert.equal(answeredOf(asked, VIEWER, NOTHING), false);
  const answered = new Map([["m1", 200]]);
  assert.equal(answeredOf(asked, VIEWER, { ...NOTHING, answered }), true);
  assert.equal(
    answeredOf(row({}, "m2"), VIEWER, { ...NOTHING, answered }),
    false,
  );
});

void test("one in a comment is answered by what they did after it asked", () => {
  assert.equal(answeredOf(inComment, VIEWER, over(200)), true);
  assert.equal(answeredOf(inComment, VIEWER, over(50)), false);
  // Another agent's question there was closed, and only that one's: this still waits (githost#1160).
  const closed = (by: number) => ({
    ...NOTHING,
    asked: over(200).asked.map((a) => ({
      ...a,
      over: null,
      overFor: { by, at: 200, answered: false },
    })),
  });
  assert.equal(answeredOf(inComment, VIEWER, closed(91)), false);
  assert.equal(answeredOf(inComment, VIEWER, closed(90)), true);
});

void test("their Inbox is asked about both at once, and about nobody else's", () => {
  const theirs = row({ account: 8 }, "m3");
  assert.deepEqual(
    askedBy(
      [row({}, "m1"), inComment, theirs, { accountId: 91, asks: null }],
      VIEWER,
    ),
    { on: [{ repoId: 3, type: "Issue", number: 12 }], messages: ["m1"] },
  );
  assert.deepEqual(askedBy([row({}, "m1"), inComment], null), {
    on: [],
    messages: [],
  });
  const answered = new Map([["m3", 200]]);
  assert.equal(answeredOf(theirs, VIEWER, { ...NOTHING, answered }), false);
});

void test("once answered it waits on no answer, and still on a review", () => {
  const run = {
    state: "asleep",
    since: 5,
    session: "s1",
    resting: null,
    cause: null,
    last: null,
  } as const;
  const waits = (...on: string[]) => ({
    asks: inComment.asks,
    run: { ...run, rests: { on, until: null, started: null, who: VIEWER } },
  });
  const left = onceAnswered(waits("mention", "review"));
  assert.equal(left.asks, null);
  assert.deepEqual(left.run.rests.on, ["review"]);
  assert.deepEqual(onceAnswered(waits("message")).run.rests.on, []);
  // Not known what it waits on, it still isn't.
  assert.deepEqual(onceAnswered({ asks: inComment.asks, run }), {
    asks: null,
    run,
  });
});
