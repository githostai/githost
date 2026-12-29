// All the reader asked for themselves, once each, with what came of it (lib/home/yours.ts, githost#1130).
import assert from "node:assert/strict";
import { test } from "node:test";
import { setZoneSource } from "../src/lib/format.ts";
import type { DoneJob, LeftJob } from "../src/lib/home/done.ts";
import type { LedAgent, LedGoal } from "../src/lib/home/led.ts";
import type { WaitingRow } from "../src/lib/home/waiting.ts";
import {
  type Asked,
  byDay,
  farWords,
  yoursLead,
  yoursOf,
  yoursWords,
} from "../src/lib/home/yours.ts";

const goal = (sentence: string, over: Partial<LedGoal> = {}): LedGoal => ({
  sentence,
  state: "open",
  shows: [],
  doneBy: null,
  byYou: true,
  setAt: 1,
  ...over,
});
const agent = (
  login: string,
  over: Partial<LedAgent>,
): LedAgent & { readonly login: string } => ({
  login,
  agentId: 9,
  said: null,
  opened: null,
  unasked: null,
  pushed: null,
  left: null,
  saidAt: 0,
  goal: null,
  asksYou: null,
  saysDone: null,
  asleep: false,
  unstarted: false,
  noWay: false,
  ask: null,
  wroteBack: null,
  heardYou: null,
  inTurn: false,
  offline: null,
  onGithost: false,
  working: false,
  stopped: null,
  rests: null,
  since: [],
  team: null,
  ...over,
});
const row = (
  who: string,
  askedFor: string,
  over: Partial<WaitingRow> = {},
): WaitingRow => ({
  key: who,
  who,
  askedFor,
  byYou: true,
  askedAt: 2,
  startedBy: null,
  since: 5,
  going: false,
  stands: "until-you",
  quote: null,
  words: "Waits.",
  on: null,
  repo: null,
  others: 0,
  act: { label: "Answer", href: `/agents/${who}#write` },
  closes: undefined,
  ...over,
});
const waitedForYou: NonNullable<LedAgent["rests"]> = {
  words: "Waiting for you",
  since: 1,
  happened: false,
  // As one that asked in a comment stands: asking, and not at rest for them.
  forReader: false,
  ended: true,
  wrote: null,
  itsWords: null,
  word: null,
};
void test("a lead that stopped while agents it started work hasn't left off (githost#1164)", () => {
  const says = (team: LedAgent["team"]) =>
    yoursOf({
      waiting: [],
      agents: [
        agent("mara/lead", { goal: goal("Two sites"), rests: leftOff, team }),
      ],
      done: [],
      left: [],
      said: new Map(),
    }).map((a) => [a.came, a.says]);
  assert.deepEqual(says("working"), [
    ["going", "Stopped for now, while agents it started work"],
  ]);
  for (const team of ["still", "unknown", null] as const)
    assert.deepEqual(says(team), [
      ["waits", "Stopped, and waits for you to check"],
    ]);
});

void test("one whose question the reader has answered or closed doesn't say that it waits for them (githost#1160)", () => {
  const says = (answered: boolean) =>
    yoursOf({
      waiting: [],
      agents: [
        agent("mara/hall", {
          goal: goal("A shorter page"),
          rests: waitedForYou,
          wroteBack: { id: 1, at: 9, answered },
        }),
      ],
      done: [],
      left: [],
      said: new Map(),
    }).map((r) => [r.came, r.says]);
  assert.deepEqual(says(true), [["going", "You answered"]]);
  assert.deepEqual(says(false), [["going", "You closed its question"]]);
});

const leftOff: NonNullable<LedAgent["rests"]> = {
  words: "Waits for you to check: it stopped",
  since: 7,
  happened: true,
  forReader: false,
  ended: true,
  wrote: null,
  itsWords: null,
  word: null,
};
const job: DoneJob = {
  kind: "job",
  title: "Opening hours",
  href: "/agents/mara/tides/goals",
  agent: "mara/tides",
  issue: null,
  shown: {
    page: "/mara/host/pull/30",
    changes: "/mara/host/pull/30/files",
    work: { repo: "mara/host", pull: 30 },
  },
  askedAt: 3,
  at: 9,
};

void test("what ended without being done is there too, and says how (githost#1130)", () => {
  const left = {
    title: "Count the ropes",
    href: "/agents/mara/ropes/goals",
    agent: "mara/ropes",
    askedAt: 4,
    ended: "replaced" as const,
    byYou: false,
    claimed: false,
    said: "Counted **40** so far.",
  };
  const said = (over: Partial<LeftJob>): string | undefined =>
    yoursOf({
      waiting: [],
      agents: [],
      done: [],
      left: [{ ...left, ...over }],
      said: new Map(),
    })[0]?.says;
  const [one] = yoursOf({
    waiting: [],
    agents: [],
    done: [],
    left: [left],
    said: new Map(),
  });
  assert.equal(one?.came, "stopped");
  assert.equal(one.words, "Counted 40 so far.");
  assert.equal(said({}), "Not done: the agent was given another job");
  assert.equal(
    said({ claimed: true }),
    "The agent said it was done, and was given another job",
  );
  assert.equal(said({ ended: "retired" }), "Not done: the agent has retired");
  assert.equal(
    said({ ended: "taken-away" }),
    "Not done: the job was taken back",
  );
  // Theirs to know already: neither red nor counted as stopped.
  const [own] = yoursOf({
    waiting: [],
    agents: [],
    done: [],
    left: [{ ...left, byYou: true }],
    said: new Map(),
  });
  assert.deepEqual(
    [own?.came, own?.says],
    ["aside", "You gave the agent another job"],
  );
  assert.equal(
    yoursWords([{ day: "Last night", asked: [one, own ?? one] }]),
    "1 has stopped and you replaced 1.",
  );
  // Of several days, which day's: it was taken for one of last night's.
  assert.equal(
    yoursWords([
      { day: "Last night", asked: [one] },
      { day: "Yesterday", asked: [own ?? one] },
    ]),
    "1 has stopped and you replaced 1 from yesterday.",
  );
  assert.equal(
    yoursWords([
      { day: "Last night", asked: [own ?? one] },
      { day: "Dec 20", asked: [own ?? one] },
    ]),
    "You replaced 2.",
  );
  const [retired] = yoursOf({
    waiting: [],
    agents: [],
    done: [],
    left: [{ ...left, ended: "retired", byYou: true }],
    said: new Map(),
  });
  assert.equal(retired?.says, "You retired the agent");
  assert.equal(
    yoursWords([{ day: null, asked: [one, own ?? one, retired] }]),
    "1 has stopped and you put aside 2.",
  );
});

void test("one its agent hasn't read isn't being worked on, though the agent is at work (githost#1130)", () => {
  const asked = (unread?: true) =>
    yoursOf({
      waiting: [],
      agents: [
        agent("mara/boats", {
          goal: goal("Late boats", { unread }),
          working: true,
        }),
      ],
      done: [],
      left: [],
      said: new Map([["mara/boats", { text: "The hire book.", at: 2 }]]),
    });
  // Nor is what it says then about this.
  assert.deepEqual(
    [asked(true)[0]?.words, asked()[0]?.words],
    [null, "The hire book."],
  );
  const says = (unread?: true) => asked(unread).map((a) => [a.came, a.says]);
  assert.deepEqual(says(true), [["going", "Hasn't begun on it"]]);
  assert.deepEqual(says(), [["going", "Still being worked on"]]);
  // The line above the list counts them as the rows say it.
  const counted = (...of: (true | undefined)[]) =>
    yoursWords([{ day: null, asked: of.flatMap((u) => asked(u)) }]);
  assert.equal(counted(true), "1 hasn't begun.");
  assert.equal(
    counted(undefined, true, true),
    "1 is being worked on and 2 haven't begun.",
  );
});

void test("one that hasn't started isn't counted as stopped (githost#1164)", () => {
  const asked = (over: Partial<LedAgent>) =>
    yoursOf({
      waiting: [],
      agents: [agent("mara/lamps", { goal: goal("New lamps"), ...over })],
      done: [],
      left: [],
      said: new Map(),
    });
  const never = asked({ unstarted: true });
  const left = asked({ rests: leftOff });
  const counted = (...of: (typeof never)[]) =>
    yoursWords([{ day: null, asked: of.flat() }]);
  assert.equal(counted(never), "1 hasn't started.");
  assert.equal(
    counted(left, never, never),
    "1 waits for you and 2 haven't started.",
  );
});

void test("each thing asked for is there once, what waits for the reader first", () => {
  const asked = yoursOf({
    waiting: [
      row("mara/parking", "Our number", { done: true }),
      row("mara/note", "The note", { quote: "What does it cost?" }),
      row("mara/build", "Build it tonight", {
        callsOff: true,
        words: "Waiting for you to start mara-laptop: wake it or turn it on.",
      }),
      // A second row of the same agent's, and one nobody here asked for.
      row("mara/note", "The note", { key: "review" }),
      row("mara/other", "Not theirs", { byYou: undefined }),
    ],
    agents: [
      agent("mara/note", { goal: goal("The note") }),
      agent("mara/boats", { goal: goal("Late boats"), working: true }),
      agent("mara/links", { goal: goal("Broken links"), rests: leftOff }),
      agent("mara/lead", {
        goal: goal("Another's", { byYou: undefined }),
        working: true,
      }),
      agent("mara/tides", { goal: goal("Opening hours", { state: "done" }) }),
    ],
    done: [job],
    left: [],
    said: new Map([
      ["mara/parking", { text: "It's on **the page**.\n\nMore.", at: 5 }],
      ["mara/note", { text: "Writing.", at: 5 }],
      ["mara/boats", { text: "Nine of 14 have come back.", at: 5 }],
      // From before this was asked: about another job.
      ["mara/links", { text: "The queue is empty.", at: 0 }],
    ]),
  });
  assert.deepEqual(
    asked.map((a) => [a.title, a.came, a.says, a.askedAt, a.words]),
    [
      ["Our number", "waits", "Ready for you to check", 2, "It's on the page."],
      ["The note", "waits", "Asks you something", 2, "What does it cost?"],
      [
        "Build it tonight",
        "waits",
        "Hasn't started, and waits for you",
        2,
        "Waiting for you to start mara-laptop: wake it or turn it on.",
      ],
      ["Broken links", "waits", "Stopped, and waits for you to check", 1, null],
      [
        "Late boats",
        "going",
        "Still being worked on",
        1,
        "Nine of 14 have come back.",
      ],
      ["Opening hours", "done", "Done", 3, null],
    ],
  );
  // Of work it calls done, the first paragraph, and the rest for whoever wants it.
  assert.deepEqual(
    asked.map((a) => a.whole),
    ["It's on the page.\nMore.", null, null, null, null, null],
  );
  assert.deepEqual(
    asked.map((a) => a.work),
    [null, null, null, null, null, { repo: "mara/host", pull: 30 }],
  );
  assert.equal(
    yoursWords([{ day: null, asked }]),
    "4 wait for you, 1 is being worked on and 1 is done.",
  );
  assert.equal(
    yoursWords([{ day: null, asked: asked.slice(0, 2) }]),
    "2 wait for you.",
  );
});

void test("they stand by when they were asked for, a night whole, and the count names the latest", () => {
  // In Chicago, six hours behind.
  const at = (title: string, day: number, hour: number): Asked => ({
    title,
    href: "/",
    agent: "mara/a",
    came: "going",
    says: "Still being worked on",
    words: null,
    whole: null,
    work: null,
    askedAt: Date.UTC(2026, 11, day, hour + 6),
  });
  const asked = [
    at("a", 26, 0),
    at("b", 26, 23),
    at("c", 27, 0),
    at("d", 26, 17),
    at("e", 27, 9),
    at("f", 25, 22),
    { ...at("g", 1, 1), askedAt: null },
  ];
  const told = (now: number): string =>
    byDay(asked, now)
      .map((d) => `${String(d.day)} ${d.asked.map((a) => a.title).join("")}`)
      .join(", ");
  const morning = Date.UTC(2026, 11, 27, 16);
  setZoneSource(() => "America/Chicago");
  assert.equal(
    told(morning),
    "Today e, Last night bc, Yesterday d, Dec 25 af, null g",
  );
  assert.equal(
    yoursLead(byDay(asked, morning), false),
    "You asked for 7 things, 1 today and 2 last night.",
  );
  assert.equal(
    yoursLead(byDay(asked.slice(1, 3), morning), false),
    "You asked for 2 things last night.",
  );
  assert.equal(
    yoursLead(byDay(asked.slice(1, 3), Date.UTC(2026, 11, 27, 7)), false),
    "You asked for 2 things tonight.",
  );
  setZoneSource(() => undefined);
  assert.equal(
    yoursLead(byDay(asked, morning), true),
    "You asked for 7 things or more.",
  );
});

void test("what an agent said is there to its end, where it says what's left; and cut, it says so (githost#1164)", () => {
  // One of the ten small leads', of 474 characters: at a question's length, the camp page and the open question were gone.
  const one =
    "Studio page on main now shows spring 2027 courses from `notes/2027.md`. " +
    "It has the prices, the open studio and the March closure, each checked against the notes a second time. ".repeat(
      2,
    ) +
    "Not yet done: the camp page. Waiting on mara to say whether under-10s need a parent.";
  assert.deepEqual(farWords(one), {
    words: one.replaceAll("`", ""),
    whole: null,
  });
  assert.deepEqual(farWords("212 of 340 are over.\n\nLeft: autumn."), {
    words: "212 of 340 are over.\nLeft: autumn.",
    whole: null,
  });
  const long = `${"Each photo opens. ".repeat(40).trim()}\n\nLeft: autumn.`;
  const { words, whole } = farWords(long);
  assert.ok(words !== null && words.length <= 600 && words.endsWith("opens."));
  assert.equal(whole?.endsWith("Left: autumn."), true);
  // Cut between two of its paragraphs, and not inside one, where it has several.
  const several = `212 of 340 are over.\n\n${"Each opens. ".repeat(60).trim()}`;
  assert.equal(farWords(several).words, "212 of 340 are over.");
  assert.deepEqual(farWords("  "), { words: null, whole: null });
});
