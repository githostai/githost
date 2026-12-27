// All the reader asked for themselves, once each, with what came of it (lib/home/yours.ts, githost#1130).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DoneJob } from "../src/lib/home/done.ts";
import type { LedAgent, LedGoal } from "../src/lib/home/led.ts";
import type { WaitingRow } from "../src/lib/home/waiting.ts";
import {
  type Asked,
  byDay,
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
const leftOff: NonNullable<LedAgent["rests"]> = {
  words: "Left off with its goal not done",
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
  shown: null,
  askedAt: 3,
  at: 9,
};

void test("each thing asked for is there once, what waits for the reader first", () => {
  const asked = yoursOf({
    waiting: [
      row("mara/parking", "Our number", { done: true }),
      row("mara/note", "The note", { quote: "What does it cost?" }),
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
  });
  assert.deepEqual(
    asked.map((a) => [a.title, a.came, a.says, a.askedAt]),
    [
      ["Our number", "waits", "Ready for you to check", 2],
      ["The note", "waits", "Asks you something", 2],
      ["Broken links", "stopped", "Left off, and isn't done", 1],
      ["Late boats", "going", "Still being worked on", 1],
      ["Opening hours", "done", "Done", 3],
    ],
  );
  assert.equal(
    yoursWords(asked),
    "2 wait for you, 1 has stopped, 1 is being worked on and 1 is done.",
  );
  assert.equal(yoursWords(asked.slice(0, 2)), "2 wait for you.");
});

void test("they stand by the day they were asked for, the latest first, in the order each day had", () => {
  const day = (n: number, hour: number): number => Date.UTC(2026, 11, n, hour);
  const at = (title: string, askedAt: number | null): Asked => ({
    title,
    href: "/",
    agent: "mara/a",
    came: "going",
    says: "Still being worked on",
    askedAt,
  });
  assert.deepEqual(
    byDay([
      at("a", day(24, 9)),
      at("b", day(26, 22)),
      at("c", null),
      at("d", day(26, 8)),
      at("e", day(24, 7)),
    ]).map((d) => d.asked.map((a) => a.title).join("")),
    ["bd", "ae", "c"],
  );
});
