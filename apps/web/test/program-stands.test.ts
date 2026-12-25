// What a started program's page says of where it stands (src/lib/program-stands.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Goal from "@githost/auth/goal";
import {
  doingNow,
  pointsElsewhere,
  restsWithPerson,
  restsUnsaid,
  standsOf,
  toldSince,
  type LeadIs,
  waitsOn,
  wrapsUp,
} from "../src/lib/program-stands.ts";

const ME = 101;
type Read = Pick<Goal.Read, "goal" | "met" | "rest">;

const held = (state: "working" | "says_done" | "idle"): Read => ({
  goal: {
    sentence: "Three friends pack from one page",
    body: "",
    issue: null,
    state,
    stateAt: 1,
    setBy: ME,
    setAt: 1,
    version: 1,
    claim: null,
    started: true,
    heard: null,
  },
  met: null,
  rest: null,
});
const met: Read = {
  goal: null,
  met: { sentence: "Three friends pack from one page", issue: null },
  rest: null,
};
const resting = (
  on: string,
  account: number | null,
  answeredAt?: number,
  asks: { readonly asks?: true } = { asks: true },
): Read => ({
  ...held("working"),
  rest: {
    as: "waiting",
    on: [on],
    what: [{ on, account, repoId: null, thing: null, ...asks, answeredAt }],
    personOnly: true,
    at: 1,
    wakeAt: null,
    lookAt: null,
  },
});
const stands = (is: LeadIs, goal: Read | null) =>
  standsOf({
    is,
    goal,
    viewerId: ME,
    started: false,
    question: false,
    told: false,
    wrote: true,
    wraps: false,
  });

void test("an asleep lead is never said to be working", () => {
  assert.equal(stands("asleep", held("working")), "asleep");
  assert.equal(stands("asleep", held("idle")), "asleep");
  assert.equal(stands("asleep", null), "asleep");
  assert.equal(stands("working", held("working")), "working");
});

void test("one that stopped without a word is never said to be reading", () => {
  const quiet = (is: LeadIs, told = false, started = false) =>
    standsOf({
      is,
      goal: held("working"),
      viewerId: ME,
      started,
      question: false,
      told,
      wrote: false,
      wraps: false,
    });
  assert.equal(quiet("asleep"), "silent");
  assert.equal(quiet("reading"), "reading");
  // Told to go on, or resting on what will wake it, it isn't stuck.
  assert.equal(quiet("asleep", true), "told");
  assert.equal(quiet("asleep", false, true), "waits");
});

void test("one that says it's done waits for its person, its session over or not", () => {
  for (const is of ["working", "asleep", "ended"] as const)
    assert.equal(stands(is, held("says_done")), "says-done");
});

void test("called done it's finished, until it's at work again", () => {
  assert.equal(stands("asleep", met), "finished");
  assert.equal(stands("ended", met), "finished");
  assert.equal(stands("working", met), "working");
});

void test("called done in the middle of a turn it's finished at once, and the page follows till the turn ends", () => {
  const wraps = (goal: Read) =>
    standsOf({
      is: "working",
      goal,
      viewerId: ME,
      started: false,
      question: false,
      told: false,
      wrote: true,
      wraps: true,
    });
  assert.equal(wraps(met), "finished");
  assert.equal(restsWithPerson("working", "finished"), false);
  // Given a goal since, that's what it's at.
  assert.equal(wraps(held("working")), "working");
  const said = (at: number, toLead: boolean) =>
    [{ by: "you", toLead, at }] as const;
  assert.equal(wrapsUp(4, 5, []), true);
  assert.equal(wrapsUp(6, 5, []), false);
  assert.equal(wrapsUp(null, 5, []), false);
  assert.equal(wrapsUp(4, null, []), false);
  // What they wrote with Done names nobody; told what's next, it's at work on that.
  assert.equal(wrapsUp(4, 5, said(6, false)), true);
  assert.equal(wrapsUp(4, 5, said(6, true)), false);
  assert.equal(wrapsUp(4, 5, said(3, true)), true);
});

void test("a question to its person is theirs until they answer, and nobody else's is", () => {
  assert.equal(stands("asleep", resting("mention", ME)), "asks");
  assert.equal(stands("asleep", resting("message", ME)), "asks");
  assert.equal(stands("asleep", resting("mention", ME, 5)), "asleep");
  assert.equal(stands("asleep", resting("mention", 7)), "waits");
});

void test("one that goes on by itself says what for, and one with nothing to wait for doesn't promise it", () => {
  const check = resting("check", null);
  assert.equal(stands("asleep", check), "waits");
  assert.deepEqual(waitsOn(check.rest, ME), ["a check to finish"]);
  // Told something with no answer needed, as its page has it: waiting, and not a question.
  const told = resting("mention", ME, undefined, {});
  assert.equal(stands("asleep", told), "waits");
  assert.deepEqual(waitsOn(told.rest, ME), ["an answer"]);
  // One of its own agents owes it: said so, or its person looks for a question to them.
  const agents = resting("message", ME + 1, undefined, {});
  assert.deepEqual(waitsOn(agents.rest, ME), ["somebody else's answer"]);
  assert.deepEqual(waitsOn(held("idle").rest, ME), []);
  assert.equal(
    standsOf({
      is: "asleep",
      goal: held("working"),
      viewerId: ME,
      started: true,
      question: false,
      told: false,
      wrote: true,
      wraps: false,
    }),
    "waits",
  );
});

void test("a question open in its session is theirs, though its turn goes on", () => {
  const asked = (is: LeadIs) =>
    standsOf({
      is,
      goal: held("working"),
      viewerId: ME,
      started: false,
      question: true,
      told: false,
      wrote: true,
      wraps: false,
    });
  assert.equal(asked("working"), "asks");
  assert.equal(asked("reading"), "asks");
  assert.equal(asked("spent"), "spent");
  assert.equal(restsWithPerson("working", "asks"), true);
});

void test("what stopped it is said before anything about its goal", () => {
  for (const is of ["spent", "failed", "unread", "starting"] as const)
    assert.equal(stands(is, held("says_done")), is);
});

void test("an open page stops asking once the next step is its reader's", () => {
  assert.equal(restsWithPerson("asleep", "says-done"), true);
  // It says it's done and still has its turn to end: its last words may be on their way.
  assert.equal(restsWithPerson("working", "says-done"), false);
  assert.equal(restsWithPerson("asleep", "asks"), true);
  assert.equal(restsWithPerson("asleep", "asleep"), false);
  assert.equal(restsWithPerson("working", "working"), false);
});

void test("once its person has spoken, the next move is the lead's, and the page keeps asking", () => {
  const after = (is: LeadIs, goal: Read | null) =>
    standsOf({
      is,
      goal,
      viewerId: ME,
      started: false,
      question: false,
      told: true,
      wrote: true,
      wraps: false,
    });
  // Its question, answered; a finished one, told what's next; one at rest.
  for (const goal of [resting("mention", ME), met, held("working"), null]) {
    assert.equal(after("asleep", goal), "told");
    assert.equal(restsWithPerson("asleep", "told"), false);
  }
  // At work it's working, stopped it's stopped, and saying it's done still waits for Done or Not yet.
  assert.equal(after("working", held("working")), "working");
  assert.equal(after("spent", held("working")), "spent");
  assert.equal(after("asleep", held("says_done")), "says-done");
});

void test("what its person said counts until a turn has ended since it was heard", () => {
  const you = (heardAt: number | null, toLead = true) =>
    ({ by: "you", toLead, heardAt }) as const;
  assert.equal(toldSince(you(null), null, 5), true);
  assert.equal(toldSince(you(6), null, 5), true);
  assert.equal(toldSince(you(6), null, null), true);
  assert.equal(toldSince(you(6), null, 9), false);
  assert.equal(toldSince(you(null, false), null, 5), false);
  assert.equal(
    toldSince({ by: "lead", toLead: false, heardAt: null }, null, 5),
    false,
  );
  assert.equal(toldSince(undefined, null, null), false);
  // A Not yet says as much, with nothing written here.
  assert.equal(toldSince(undefined, 6, 5), true);
  assert.equal(toldSince(undefined, 6, 9), false);
});

void test("a question is said while the lead works on, until its person answers", () => {
  const during = (goal: Read) =>
    standsOf({
      is: "working",
      goal,
      viewerId: ME,
      started: false,
      question: false,
      told: false,
      wrote: true,
      wraps: false,
    });
  assert.equal(during(resting("mention", ME)), "works-and-asks");
  assert.equal(during(resting("mention", ME, 9)), "working");
  // A mention that asks nothing, and a question to somebody else.
  assert.equal(during(resting("mention", ME, undefined, {})), "working");
  assert.equal(during(resting("mention", 7)), "working");
  // It goes on, so an open page goes on asking how it is.
  assert.equal(restsWithPerson("working", "works-and-asks"), false);
});

void test("the lead's status is shown while it says more than its last comment, and nothing is asked (githost#996)", () => {
  const status = { text: "Waiting for the write limit.", at: 50, home: null };
  const lead = (at: number, editedAt: number | null = null) =>
    ({ by: "lead", at, editedAt }) as const;
  assert.equal(doingNow(status, "working", [lead(40)]), status);
  // Before its first comment, and when it stopped without one.
  assert.equal(doingNow(status, "reading", []), status);
  assert.equal(doingNow(status, "silent", []), status);
  // What its person said since doesn't make it older than its own comment.
  assert.equal(
    doingNow(status, "waits", [
      lead(40),
      { by: "you", at: 60, editedAt: null },
    ]),
    status,
  );
  // A comment as new, or brought up to date since, says it better.
  assert.equal(doingNow(status, "working", [lead(50)]), null);
  assert.equal(doingNow(status, "working", [lead(40, 55)]), null);
  // Something is asked of its person, or it's over: that's what they read.
  for (const stands of [
    "asks",
    "says-done",
    "finished",
    "told",
    "spent",
  ] as const)
    assert.equal(doingNow(status, stands, [lead(40)]), null, stands);
  assert.equal(doingNow(null, "working", []), null);
});

void test("a lead's last words are asked for only where it rests and wrote its person nothing since they spoke", () => {
  const you = { by: "you" } as const;
  const lead = { by: "lead" } as const;
  assert.equal(restsUnsaid("silent", []), true);
  // Told something, it had its turn and ended it with no answer on the issue.
  assert.equal(restsUnsaid("asleep", [lead, you]), true);
  assert.equal(restsUnsaid("failed", []), true);
  // Told "tomorrow", it answered only in its session, and watches the issue for the rest.
  assert.equal(restsUnsaid("waits", [lead, you]), true);
  assert.equal(restsUnsaid("waits", [you, lead]), false);
  // It wrote to them: that's what they read.
  assert.equal(restsUnsaid("asleep", [you, lead]), false);
  assert.equal(restsUnsaid("ended", [lead]), false);
  // It goes on, or something is asked of its person.
  for (const stands of ["working", "told", "asks", "says-done"] as const)
    assert.equal(restsUnsaid(stands, [you]), false, stands);
});

void test("what a lead points to leaves out the program's own issue, which its page shows already", () => {
  const here = new URL("https://githost.ai/new/program/1");
  const release = "https://githost.ai/ada/birds/releases/tag/guide";
  const kept = (...hrefs: string[]) =>
    pointsElsewhere(
      hrefs.map((href) => ({ href })),
      "/ada/birds/issues/1",
      here,
    ).map((e) => e.href);
  assert.deepEqual(
    kept(
      "https://githost.ai/ada/birds/issues/1#issuecomment-2",
      "https://githost.ai/Ada/Birds/issues/1",
      "/ada/birds/issues/1",
      release,
    ),
    [release],
  );
  // Another issue, and the same path on another site, are elsewhere.
  const others = [
    "/ada/birds/issues/12",
    "https://example.com/ada/birds/issues/1",
  ];
  assert.deepEqual(kept(...others), others);
});
