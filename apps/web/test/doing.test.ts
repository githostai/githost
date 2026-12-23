// What an agent in a codespace is said to be about, in the row of who's here and in its own place (lib/workspace/doing.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AskedIn } from "../src/lib/account/asked-in.ts";
import type { Spoke } from "../src/lib/account/spoke-words.ts";
import type { AgentThere } from "../src/lib/machine-view.ts";
import {
  doingOf,
  howHere,
  howItIs,
  questionTo,
} from "../src/lib/workspace/doing.ts";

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
  question: null,
  atATime: null,
  mark: { day: "", night: "" },
};

void test("the row says who waits for its person first, also in a codespace that's asleep", () => {
  const how = (a: Partial<AgentThere>, up = true) =>
    howItIs({ ...there, ...a }, up, false);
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
  assert.deepEqual(howHere(false, "asked", false), {
    words: "Waiting for you",
    yours: true,
  });
  assert.equal(howHere(false, "working", false).words, "resting");
  assert.equal(howHere(true, "resting", false).words, "working");
  assert.equal(howHere(true, "asked", false).words, "working");
  assert.equal(howHere(undefined, "asks", false).yours, true);
  assert.equal(howHere(undefined, undefined, false).words, "awake");
});

void test("what it asked goes with it to its place, with where to answer", () => {
  const none: AskedIn = { names: new Map(), words: new Map(), over: new Map() };
  const inComment: Spoke = {
    ...resting,
    asks: {
      id: ADA.id,
      since: 1,
      on: "mention",
      repoId: 3,
      thing: "issue/12",
      machine: null,
    },
  };
  const read: AskedIn = {
    ...none,
    names: new Map([[3, "ada/tides"]]),
    words: new Map([
      [
        "ada/scout",
        { words: "Sailors or swimmers?", wrote: { what: "comment", id: 9 } },
      ],
    ]),
  };
  assert.deepEqual(questionTo(inComment, read, ADA.id), {
    text: "Sailors or swimmers?",
    on: { href: "/ada/tides/issues/12#issuecomment-9", name: "ada/tides#12" },
  });
  // Where the Inbox has no words of it, it still says where.
  assert.deepEqual(
    questionTo(inComment, { ...none, names: read.names }, ADA.id),
    { text: "", on: { href: "/ada/tides/issues/12", name: "ada/tides#12" } },
  );
  // In a repository they don't read, or asked of somebody else, nothing.
  assert.equal(questionTo(inComment, none, ADA.id), null);
  assert.equal(questionTo(inComment, read, 8), null);

  const asked = (cut: boolean): Spoke => ({
    ...resting,
    asks: asks("message"),
    withMe: {
      readers: null,
      last: null,
      next: null,
      asked: { id: "m1", text: "Which port?", cut, at: 1 },
    },
  });
  assert.deepEqual(questionTo(asked(false), none, ADA.id), {
    text: "Which port?",
    on: null,
  });
  assert.equal(questionTo(asked(true), none, ADA.id)?.on?.name, "its page");
  // One open in its session is answered there.
  assert.equal(
    questionTo({ ...resting, asks: asks("session") }, none, ADA.id),
    null,
  );
});

void test("one between turns with a command still going says so, in the row and in its place", () => {
  const between = { ...there, state: "awake", doing: "resting" } as const;
  assert.equal(howItIs(between, true, true).words, "running a command");
  assert.equal(howItIs(between, true, false).words, "resting");
  assert.equal(howHere(false, "resting", true).words, "running a command");
  // At work, asking or asleep, that is what's said.
  assert.equal(howHere(true, "resting", true).words, "working");
  assert.equal(
    howItIs({ ...between, doing: "asks" }, true, true).words,
    "Waiting for you",
  );
  assert.equal(
    howItIs({ ...between, state: "asleep" }, true, true).words,
    "asleep",
  );
});
