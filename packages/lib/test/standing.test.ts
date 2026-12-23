// packages/lib/src/standing.ts: how an agent is, worked out once from what each reader knows.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type StandingFacts,
  standingWords,
  standsOf,
} from "../src/standing.ts";

const ADA = 7;
/** Between turns since 50, on a goal of ada's still being worked on, with nothing in its way. */
const facts = (over: Partial<StandingFacts>): StandingFacts => ({
  retiredAt: null,
  revokedAt: null,
  stoppedAt: null,
  hold: null,
  ask: null,
  goal: { state: "working", setBy: ADA, since: 10 },
  session: { state: "running", since: 20 },
  turn: { in: false, since: 50 },
  unheardSince: null,
  writtenSince: false,
  startedSince: null,
  ...over,
});
const is = (over: Partial<StandingFacts>) => {
  const s = standsOf(facts(over));
  return [s.is, s.need, s.since];
};
const IDLE = { state: "idle", setBy: ADA, since: 50 } as const;
const IN_TURN = { in: true, since: 60 };

void test("a turn that ended with the goal not done isn't resting, until somebody writes", () => {
  assert.deepEqual(is({ goal: IDLE }), ["goal-not-done", "idle", 50]);
  assert.deepEqual(is({ goal: IDLE, writtenSince: true }), [
    "resting",
    null,
    50,
  ]);
  assert.deepEqual(is({ goal: null }), ["resting", null, 50]);
  // Asleep since, it's the same agent with the same thing to do.
  const session = { state: "asleep", since: 90 } as const;
  assert.deepEqual(is({ goal: IDLE, session }), ["goal-not-done", "idle", 50]);
  assert.deepEqual(is({ goal: null, session }), ["resting", null, 90]);
});

void test("one that was woken is working, though its goal still reads idle", () => {
  assert.deepEqual(is({ goal: IDLE, turn: IN_TURN }), ["working", null, 60]);
});

void test("a session that's up isn't at work once its turn ended", () => {
  assert.equal(is({})[0], "resting");
  assert.equal(is({ turn: IN_TURN })[0], "working");
  // Not known isn't no: nothing says that it rests.
  assert.equal(is({ turn: undefined })[0], "working");
  assert.equal(is({ turn: undefined, goal: IDLE })[0], "goal-not-done");
});

void test("what it asked holds it, or is said beside its work", () => {
  const ask = { who: ADA, since: 55, holds: false, forRoom: false };
  assert.deepEqual(is({ ask }), ["asking", "asks", 55]);
  assert.deepEqual(is({ ask, turn: IN_TURN }), ["working", "asks", 60]);
  assert.deepEqual(is({ ask: { ...ask, holds: true }, turn: IN_TURN }), [
    "asking",
    "asks",
    55,
  ]);
  assert.deepEqual(is({ ask: { ...ask, forRoom: true } }), [
    "goes-on",
    "waits",
    55,
  ]);
  const goal = { state: "says_done", setBy: ADA, since: 40 } as const;
  assert.deepEqual(is({ goal }), ["says-done", "asks", 40]);
  assert.deepEqual(is({ goal, turn: IN_TURN }), ["working", "asks", 60]);
});

void test("what holds it says whether it goes on by itself; what somebody chose holds nothing", () => {
  const hold = (cause: "limit" | "budget" | "closed" | null, until = 99) => ({
    hold: { cause, since: 70, until: until === 0 ? null : until },
  });
  assert.deepEqual(is(hold("limit")), ["goes-on", "waits", 70]);
  assert.deepEqual(is(hold("limit", 0)), ["stuck", "stuck", 70]);
  assert.deepEqual(is(hold("budget")), ["stuck", "stuck", 70]);
  assert.deepEqual(is(hold(null)), ["stuck", "stuck", 70]);
  assert.equal(is(hold("closed"))[0], "resting");
  assert.deepEqual(is({ ...hold("budget"), stoppedAt: 80 }), [
    "stopped",
    null,
    80,
  ]);
  assert.equal(is({ stoppedAt: 80, retiredAt: 85 })[0], "retired");
});

void test("not getting messages comes before its goal, and a wait for its own work before resting", () => {
  assert.deepEqual(is({ goal: IDLE, unheardSince: 65 }), [
    "unheard",
    "unheard",
    65,
  ]);
  assert.deepEqual(is({ startedSince: 66 }), ["waiting", null, 66]);
  assert.equal(is({ startedSince: undefined })[0], "resting");
});

void test("with no session: starting, ended, or never begun", () => {
  const at = (state: "starting" | "none" | "never") =>
    is({ session: { state, since: 30 }, turn: undefined })[0];
  assert.deepEqual(
    [at("starting"), at("none"), at("never")],
    ["starting", "ended", "not-started"],
  );
});

void test("only whoever it waits for reads that it waits for them", () => {
  const ask = { who: ADA, since: 55, holds: true, forRoom: false };
  const asks = standsOf(facts({ ask }));
  assert.equal(standingWords(asks, ADA).label, "Waiting for you");
  assert.equal(standingWords(asks, 8).label, "Waiting for an answer");
  assert.equal(standingWords(asks, null).label, "Waiting for an answer");
  const idle = standingWords(standsOf(facts({ goal: IDLE })), ADA);
  assert.equal(idle.label, "Goal not done");
  assert.equal(idle.says, "ended its turn with its goal not done");
});
