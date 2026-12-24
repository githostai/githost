// What taking somebody off a computer's list says of the agents they started there (githost#1037).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  idsOf,
  offWords,
  sentences,
  stoppedWords,
  theirsOf,
} from "../src/lib/account/taking-off.ts";

const MAYA = 7;
const LEAD = 2 ** 40 + 1;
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
  assert.deepEqual(sentences("maya", theirs, true), [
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
  assert.equal(
    sentences("maya", theirs, true).join(" "),
    "maya can't start agents here anymore. The 3 agents that maya started are still here: tides, charts, and names. " +
      "Left running, they go on doing what maya asks, and can start others here. Stopping them pushes their work first.",
  );
  assert.match(
    sentences("maya", theirs, false).join(" "),
    /This computer is offline, so they can't be stopped from here until it's back\.$/,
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
  assert.match(
    sentences("ada/lead", theirs, true).join(" "),
    /^lead comes off the list\. It's at work here itself.* githost doesn't know who started 2 other agents here: tides and one that's gone\.$/,
  );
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
