// What taking somebody off a computer's list says of the agents they started there (githost#1037).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  beforeOff,
  idsOf,
  offWords,
  stoppedWords,
  theirsOf,
} from "../src/lib/account/taking-off.ts";

const MAYA = 7;
const LEAD = 2 ** 40 + 1;
const lines = (...of: Parameters<typeof beforeOff>): string[] => {
  const { said, facts } = beforeOff(...of);
  return [said, ...facts.map((f) => `${f.lead} ${f.text}`)];
};
const at = (agentId: number, agent: string, state = "running") => ({
  agentId,
  agent,
  state,
});

void test("nothing of theirs there: one short sentence", () => {
  const theirs = theirsOf(
    [{ agentId: 11, letIn: 1 }],
    [at(11, "ada/kelp")],
    MAYA,
  );
  assert.deepEqual(theirs, {
    agents: [],
    stoppable: 0,
    unknown: [],
    itself: false,
  });
  assert.deepEqual(lines("maya", theirs, true), [
    "maya can't start anything more on this computer.",
  ]);
});

void test("names those they started, asleep ones too, and never one that has ended", () => {
  const theirs = theirsOf(
    [11, 12, 13, 14].map((agentId) => ({ agentId, letIn: MAYA })),
    [
      at(11, "ada/tides"),
      at(12, "ada/charts", "asleep"),
      at(13, "ada/names", "stopping"),
      at(14, "ada/gone", "ended"),
    ],
    MAYA,
  );
  assert.equal(theirs.stoppable, 2);
  assert.deepEqual(lines("maya", theirs, true), [
    "maya can't start agents here anymore.",
    "Started by maya and still here: tides, charts, and names.",
    "If you leave them running, they go on doing what maya asks, and can start others here.",
    "If you stop them, they push their work first.",
  ]);
  assert.equal(
    lines("maya", theirs, false).at(-1),
    "This computer is offline, so they can't be stopped from here until it's back.",
  );
  assert.deepEqual(
    lines("maya", { ...theirs, agents: ["ada/names"], stoppable: 0 }, true),
    [
      "maya can't start agents here anymore.",
      "Started by maya and still here: names. It's stopping now.",
    ],
  );
});

void test("says so of an agent githost doesn't know the starter of, and of the one taken off, at work there itself", () => {
  const on = [
    { agentId: LEAD, letIn: LEAD },
    { agentId: 11, letIn: null },
  ];
  const theirs = theirsOf(
    on,
    [at(LEAD, "ada/lead"), at(11, "ada/tides"), at(12, "")],
    LEAD,
  );
  assert.deepEqual(theirs.unknown, ["ada/tides", "one that's gone"]);
  assert.equal(theirs.itself, true);
  // It's never among those it started, so stopping those leaves it be.
  assert.deepEqual(idsOf(on, LEAD), []);
  assert.deepEqual(lines("ada/lead", theirs, true), [
    "lead comes off the list. It's at work here itself, so it can start others beside it until its own session ends.",
    "Also here, and githost doesn't know who started: tides and one that's gone.",
  ]);
});

void test("after: how many were asked to stop", () => {
  assert.match(
    stoppedWords("maya", false, 0),
    /^maya can't start agents on this computer anymore\. Nothing they started was left to stop/,
  );
  assert.match(
    stoppedWords("maya", false, 1),
    /The agent they started was asked/,
  );
  assert.match(
    stoppedWords("maya", false, 3),
    /The 3 agents they started were asked/,
  );
});

void test("after: an agent still at work there isn't said to be unable to start others", () => {
  const off =
    "ada/lead is off the list. It's still at work here, under Sessions, below, and can start others until its own session ends.";
  assert.equal(offWords("ada/lead", true), off);
  assert.equal(
    stoppedWords("ada/lead", true, 3),
    `${off} The 3 agents it started were asked to stop, and push their work first. Each leaves Sessions once it has stopped.`,
  );
});
