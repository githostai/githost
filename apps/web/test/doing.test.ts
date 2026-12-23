// What an agent in a codespace is said to be about, in the row of who's here and in its own place (lib/workspace/doing.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Spoke } from "../src/lib/account/spoke-words.ts";
import type { AgentThere } from "../src/lib/machine-view.ts";
import { doingOf, howHere, howItIs } from "../src/lib/workspace/doing.ts";

const ADA = { id: 7, login: "ada" };
const resting: Spoke = {
  id: 1,
  login: "ada/scout",
  said: null,
  withheld: false,
  elsewhere: false,
  madeAt: 0,
  creator: "ada",
  working: false,
  starting: false,
  waiting: false,
  asleep: false,
  asks: null,
  wroteBack: null,
  retired: false,
  trouble: null,
  goal: null,
  withMe: null,
};
const working: Spoke = { ...resting, working: true };
const asks = (on: string, thing: string | null = null): Spoke["asks"] => ({
  id: ADA.id,
  since: 1,
  on,
  repoId: null,
  thing,
  machine: null,
});

void test("one that stopped until its person answers waits for them, and one that works on doesn't", () => {
  for (const on of ["issue", "message"])
    assert.equal(doingOf({ ...resting, asks: asks(on) }, true, ADA), "asks");
  assert.equal(
    doingOf({ ...working, asks: asks("issue") }, false, ADA),
    "asked",
  );
  // A question open in its session holds it, though the session runs.
  assert.equal(
    doingOf({ ...working, asks: asks("session") }, false, ADA),
    "asks",
  );
  // Asked of somebody else, it isn't the viewer's.
  const theirs = { ...resting, asks: asks("issue") };
  assert.equal(doingOf(theirs, true, { id: 8, login: "ben" }), "resting");
});

void test("one at work, between turns, or whose start is held says so", () => {
  assert.equal(doingOf(working, false, ADA), "working");
  assert.equal(doingOf(resting, true, ADA), "resting");
  assert.equal(
    doingOf({ ...resting, asks: asks("codespace", "full") }, false, ADA),
    null,
  );
});

const there: AgentThere = {
  session: "s1",
  login: "ada/scout",
  name: "scout",
  state: "awake",
  held: false,
  needs: null,
  trouble: null,
  doing: null,
  atATime: null,
  mark: { day: "", night: "" },
};

void test("the row says who waits for its person first, also in a codespace that's asleep", () => {
  const how = (a: Partial<AgentThere>, up = true) =>
    howItIs({ ...there, ...a }, up);
  for (const up of [true, false])
    assert.deepEqual(how({ doing: "asks", state: "asleep" }, up), {
      words: "Waiting for you",
      yours: true,
    });
  assert.deepEqual(how({ doing: "asked" }), {
    words: "working, and asked you something",
    yours: false,
  });
  assert.equal(
    how({ state: "starting", needs: "room" }).words,
    "waiting for room",
  );
  assert.equal(how({ state: "starting", needs: "sign-in" }).yours, true);
  assert.equal(how({ doing: "resting" }).words, "resting");
  // What its row had it doing before it slept isn't so now.
  assert.equal(how({ doing: "working", state: "asleep" }).words, "asleep");
  assert.equal(how({ doing: "working" }, false).words, "asleep");
  assert.equal(how({ trouble: "Out of budget" }).words, "Out of budget");
  assert.equal(how({}).words, "awake");
});

void test("in its own place its machine's word on whether it's in a turn goes first", () => {
  // Its row hears of a turn's end late, and of its question at once.
  assert.deepEqual(howHere(false, "asked"), {
    words: "Waiting for you",
    yours: true,
  });
  assert.equal(howHere(false, "working").words, "resting");
  assert.equal(howHere(true, "resting").words, "working");
  assert.equal(howHere(true, "asked").words, "working");
  assert.equal(howHere(undefined, "asks").yours, true);
  assert.equal(howHere(undefined, undefined).words, "awake");
});
