// What an agent in a codespace is said to be about, in the row of who's here and in its own place (lib/workspace/doing.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Stands } from "@githost/lib/standing";
import type { AskedIn } from "../src/lib/account/asked-in.ts";
import type { Spoke } from "../src/lib/account/spoke-words.ts";
import type { AgentStands, AgentThere } from "../src/lib/machine-view.ts";
import {
  howHere,
  howItIs,
  type HowItIs,
  questionTo,
  standsThere,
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
const asks = (on: string, thing: string | null = null): Spoke["asks"] => ({
  id: ADA.id,
  since: 1,
  on,
  repoId: null,
  thing,
  machine: null,
});

const NOW = 10 * 60_000;
/** One that stands so, as its person's page has it. */
const stands = (
  is: Stands["is"],
  more: Partial<Stands<number>> = {},
): AgentStands =>
  standsThere(
    {
      is,
      since: null,
      need: null,
      who: null,
      cause: null,
      until: null,
      waits: null,
      teamWorks: null,
      unread: false,
      ...more,
    },
    ADA.id,
    NOW,
  );
const started = {
  since: 1,
  started: { count: 1, kind: "command" },
  on: [],
  until: null,
} as const;
const review = {
  since: 1,
  started: null,
  on: ["review"],
  until: null,
} as const;

void test("what waits for its person's review says that's what it waits for", () => {
  const waits = { waits: review, who: ADA.id };
  assert.equal(stands("waiting", waits).review, true);
  assert.equal(stands("waiting", { waits: review }).review, false);
  assert.equal(
    stands("waiting", { waits: started, who: ADA.id }).review,
    false,
  );
  assert.equal(stands("asking", waits).review, false);
});

const there: AgentThere = {
  session: "s1",
  login: "ada/scout",
  name: "scout",
  state: "awake",
  held: false,
  needs: null,
  stands: null,
  question: null,
  atATime: null,
  mark: { day: "", night: "" },
};

/** What's said, whether it's theirs to act on, and the mark and color it has where it's drawn as a label. */
const drawn = ({ words, yours, look }: HowItIs) => [
  words,
  yours,
  look === null ? null : `${look.icon} ${look.v}`,
];
const how = (a: Partial<AgentThere>, up = true) =>
  howItIs({ ...there, ...a }, up);

void test("the row says who waits for its person first, also in a codespace that's asleep", () => {
  const yours = ["Waiting for you", true, "comment attention"];
  for (const is of ["asking", "says-done"] as const)
    for (const up of [true, false])
      assert.deepEqual(
        drawn(
          how({ stands: stands(is, { who: ADA.id }), state: "asleep" }, up),
        ),
        yours,
      );
  // Its goal isn't done, and a word from its person is all it takes. There's no question to answer.
  assert.deepEqual(
    drawn(
      how({
        stands: stands("goal-not-done", { who: ADA.id }),
        state: "asleep",
      }),
    ),
    ["Goal not done", true, "target attention"],
  );
  // So does one that waits for their review, though it asked nothing.
  assert.deepEqual(
    drawn(
      how({
        stands: stands("waiting", { who: ADA.id, waits: review }),
        state: "asleep",
      }),
    ),
    yours,
  );
  // Asked of somebody else, it isn't theirs to answer.
  assert.deepEqual(drawn(how({ stands: stands("asking", { who: 8 }) })), [
    "waiting for somebody",
    false,
    null,
  ]);
  assert.deepEqual(drawn(how({ stands: stands("working", { who: ADA.id }) })), [
    "working, and asked you something",
    false,
    null,
  ]);
});

void test("what somebody has to put right is marked as on the agent's own page", () => {
  for (const [s, want] of [
    [stands("stuck", { cause: "budget" }), "Out of budget, stop attention"],
    [stands("stuck", { cause: "key-refused" }), "Can't go on, x-circle danger"],
    [
      stands("unheard", { since: NOW - 6 * 60_000 }),
      "Not getting messages for 6\u00a0minutes, alert attention",
    ],
    [stands("stopped"), "stopped, "],
  ] as const) {
    const [words, , look] = drawn(how({ stands: s, state: "asleep" }));
    assert.equal(`${String(words)}, ${String(look ?? "")}`, want);
  }
});

void test("what its start waits for there, and that it rests, are the codespace's to say", () => {
  const starting = { state: "starting", stands: stands("starting") } as const;
  assert.equal(how({ ...starting, needs: "room" }).words, "waiting for room");
  assert.equal(how({ ...starting, needs: "sign-in" }).yours, true);
  assert.equal(how(starting).words, "starting");
  // What its row had it doing before it slept isn't so now, nor is what it started still running.
  for (const s of [stands("working"), stands("waiting", { waits: started })]) {
    assert.equal(how({ stands: s, state: "asleep" }).words, "resting");
    assert.equal(how({ stands: s }, false).words, "resting");
  }
  assert.equal(
    how({ stands: stands("waiting", { waits: review }), state: "asleep" })
      .words,
    "waiting",
  );
  // Its row hasn't heard yet that it's back.
  assert.equal(how({ stands: stands("ended") }).words, "starting");
  assert.equal(how({}).words, "");
});

void test("the row has the words Home and its own page have", () => {
  assert.equal(how({ stands: stands("resting") }).words, "resting");
  assert.equal(
    how({ stands: stands("waiting", { waits: started }) }).words,
    "running a command",
  );
});

void test("in its own place its machine's word on whether it's in a turn goes first", () => {
  // Its row hears of a turn's end late, and of its question at once.
  const asked = stands("working", { who: ADA.id });
  assert.equal(howHere(false, asked).words, "Waiting for you");
  assert.equal(howHere(false, asked).yours, true);
  assert.equal(howHere(true, asked).words, "working");
  assert.equal(howHere(false, stands("working")).words, "resting");
  assert.equal(howHere(true, stands("resting")).words, "working");
  assert.equal(
    howHere(undefined, stands("asking", { who: ADA.id })).yours,
    true,
  );
  assert.equal(
    howHere(false, stands("waiting", { waits: started })).words,
    "running a command",
  );
  assert.equal(howHere(undefined, stands("working")).words, "working");
  assert.equal(howHere(undefined, undefined).words, "");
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
