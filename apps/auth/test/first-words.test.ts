// What a new session is told as it starts (githost#857): what whoever starts it says, its goal's brief, a Not yet, and
// what an earlier session was told. That the agent then hears it is held by the tests that start a real agent's object.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Goal from "../src/goal/goal.ts";
import { firstWords, type StartSaid } from "../src/session/first-words.ts";

const ADA = 1;
const BEN = 2;

/** Ada's goal for the agent, set at 200 with a brief. */
const goal: Goal.Val = {
  sentence: "Mend the tides page",
  body: "It shows yesterday's tides.",
  issue: null,
  state: "working",
  stateAt: 200,
  setBy: ADA,
  setAt: 200,
  version: 2,
  acts: 1,
  claim: null,
  lastCall: null,
  pulls: [],
  heardAt: 0,
};
const notYet: Goal.Val = {
  ...goal,
  lastCall: {
    verdict: "not_yet",
    reason: "It's an hour out",
    overrules: null,
    evidence: [],
    seq: 2,
    by: ADA,
    at: 250,
    version: 2,
  },
};

type Spoken = NonNullable<StartSaid["last"]>;

/** A session Ada started before the goal was set, which she told something; its last turn ended at 150. */
const spoken: Spoken = {
  message: "Look at the harbor first",
  endedBy: null,
  goalVersion: 0,
  goalSetBy: ADA,
  startedAt: 100,
  doing: {
    activity: "idle",
    activitySince: 150,
    activityAt: 150,
    waits: null,
    started: null,
    wakeAt: null,
  },
};
const doing = spoken.doing;
/** The same, that had a turn since the goal and the Not yet. */
const heardAll: Spoken = {
  ...spoken,
  doing: doing === null ? null : { ...doing, activitySince: 300 },
};

/** Ada starts an agent that has no goal and never ran, saying nothing. */
const plain: StartSaid = {
  by: ADA,
  message: null,
  given: null,
  goal: null,
  agentGoal: undefined,
  goalBeforeItsPerson: () => false,
  last: undefined,
  goesOn: false,
  takenOver: false,
  neverRan: () => undefined,
};
const onGoal: StartSaid = {
  ...plain,
  goal: { text: goal.sentence },
  agentGoal: goal,
};

void describe("what a new session is told: its goal", () => {
  void it("is what whoever starts it says, and nothing where they say nothing", () => {
    const nothing = {
      message: null,
      earlier: null,
      saidBy: ADA,
      line: undefined,
    };
    assert.deepEqual(firstWords(plain), nothing);
    assert.deepEqual(firstWords({ ...plain, message: "Hi" }), {
      ...nothing,
      message: "Hi",
    });
  });

  void it("has the goal's brief, before what's said now", () => {
    assert.equal(firstWords(onGoal).message, goal.body);
    const said = firstWords({ ...onGoal, message: "Start with the harbor" });
    assert.match(
      said.message ?? "",
      /^The goal's brief, from when it was set:\n\nIt shows .*\n\nSaid now, with this start:\n\nStart with the harbor$/s,
    );
    // Said once where it's the same words.
    assert.equal(
      firstWords({ ...onGoal, message: goal.body }).message,
      goal.body,
    );
  });

  void it("says whose the brief is where somebody else starts it, on a line of its own where they say nothing", () => {
    assert.deepEqual(firstWords({ ...onGoal, by: BEN }), {
      message: null,
      earlier: null,
      saidBy: BEN,
      line: { message: goal.body, by: ADA },
    });
    const said = firstWords({ ...onGoal, by: BEN, message: "Hurry" });
    assert.match(said.message ?? "", /in the words of whoever set it:/);
    assert.equal(said.line, undefined);
  });

  void it("leaves the brief out where its conversation has heard it, or it's from before its person", () => {
    const goesOn = { ...onGoal, goesOn: true };
    assert.equal(firstWords({ ...goesOn, last: spoken }).message, goal.body);
    assert.equal(firstWords({ ...goesOn, last: heardAll }).message, null);
    // Nobody knows what a session that never said anything has heard.
    assert.equal(
      firstWords({ ...goesOn, last: { ...spoken, doing: null } }).message,
      goal.body,
    );
    assert.equal(
      firstWords({ ...onGoal, goalBeforeItsPerson: () => true }).message,
      null,
    );
  });

  void it("has nothing of the agent's goal where it starts on another", () => {
    const given = { text: "Write the changelog" };
    const words = firstWords({
      ...onGoal,
      agentGoal: notYet,
      given,
      goal: given,
      message: "Today's",
    });
    assert.equal(words.message, "Today's");
    assert.equal(words.line, undefined);
  });
});

void describe("what a new session is told: a Not yet", () => {
  const start = { ...onGoal, agentGoal: notYet };

  void it("comes after the start's own words, with the brief for a conversation that knows nothing of the goal", () => {
    const words = firstWords({ ...start, message: "Go on" });
    assert.equal(words.message, "Go on");
    assert.equal(words.line?.by, ADA);
    assert.match(words.line.message, /It shows yesterday's tides\./);
    assert.match(words.line.message, /Not yet: It's an hour out$/);
  });

  void it("comes alone to a conversation that goes on, and not where that has heard it", () => {
    assert.deepEqual(
      firstWords({ ...start, goesOn: true, last: spoken }).line,
      {
        message: "Not yet: It's an hour out",
        by: ADA,
      },
    );
    const heard = firstWords({ ...start, goesOn: true, last: heardAll });
    assert.equal(heard.line, undefined);
    assert.equal(heard.message, null);
  });

  void it("comes without a brief from before its person", () => {
    assert.deepEqual(
      firstWords({ ...start, goalBeforeItsPerson: () => true }).line,
      { message: "Not yet: It's an hour out", by: ADA },
    );
  });
});

void describe("what a new session is told: what an earlier one was", () => {
  const anew = { ...plain, last: spoken };

  void it("is told again where the conversation is lost, as the words of whoever said it", () => {
    // Its words go with what's said of the session it left, so they aren't this start's.
    assert.deepEqual(firstWords({ ...anew, by: BEN }), {
      message: null,
      earlier: spoken.message,
      saidBy: ADA,
      line: undefined,
    });
  });

  void it("isn't, given something new to do, or once somebody else took it over", () => {
    const given = { text: "Write the changelog" };
    for (const start of [
      { ...anew, message: "Something else" },
      { ...anew, given, goal: given },
      { ...anew, takenOver: true },
    ]) {
      const words = firstWords({
        ...start,
        neverRan: () => assert.fail("read a start whose words aren't told"),
      });
      assert.equal(words.earlier, null);
      assert.equal(words.saidBy, ADA);
    }
  });

  void it("is what the goal says now, where the words came of an earlier state of it", () => {
    const last = { ...spoken, goalVersion: 1 };
    const words = firstWords({ ...onGoal, last });
    assert.equal(words.earlier, goal.body);
    assert.equal(words.line, undefined);
    // Its goal done, there's nothing to say of it.
    const done = firstWords({
      ...plain,
      last,
      agentGoal: { ...goal, state: "done" },
    });
    assert.equal(done.earlier, null);
  });

  void it("going on, is only what a start that never ran was given to say, and not one somebody stopped", () => {
    const goesOn = { ...plain, last: spoken, goesOn: true };
    const never = { ...spoken, message: "Then the jetty" };
    assert.equal(firstWords(goesOn).message, null);
    assert.equal(
      firstWords({ ...goesOn, neverRan: () => never }).message,
      "Then the jetty",
    );
    assert.equal(
      firstWords({ ...goesOn, neverRan: () => ({ ...never, endedBy: ADA }) })
        .message,
      null,
    );
    const theirs = firstWords({ ...goesOn, by: BEN, neverRan: () => never });
    assert.match(
      theirs.message ?? "",
      /^Said by somebody else, with an earlier start that never ran:\n\nThen the jetty$/,
    );
    assert.equal(theirs.saidBy, ADA);
  });

  void it("beginning anew, is the newest: a start that never ran before the session it was to go on from", () => {
    const never = { ...spoken, message: "Then the jetty", endedBy: ADA };
    assert.equal(
      firstWords({ ...anew, neverRan: () => never }).earlier,
      "Then the jetty",
    );
    assert.equal(
      firstWords({ ...anew, neverRan: () => ({ ...never, message: null }) })
        .earlier,
      spoken.message,
    );
  });
});
