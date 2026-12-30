// packages/lib/src/standing.ts: how an agent is, worked out once from what each reader knows.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LATE_MS,
  type StandingFacts,
  standingWords,
  standsOf,
} from "../src/standing.ts";

const ADA = 7;
const NOW = 98;
/** Between turns since 50, on a goal of ada's still being worked on, with nothing in its way. */
const facts = (
  over: Partial<StandingFacts<number>>,
): StandingFacts<number> => ({
  retired: null,
  revoked: null,
  unavailable: false,
  stopped: null,
  hold: null,
  ask: null,
  goal: { state: "working", setBy: ADA, since: 10 },
  session: { state: "running", since: 20 },
  turn: { in: false, since: 50 },
  unheardSince: null,
  writtenSince: false,
  waits: null,
  teamWorks: undefined,
  unread: undefined,
  ...over,
});
const is = (over: Partial<StandingFacts<number>>) => {
  const s = standsOf(facts(over), NOW);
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

void test("one whose goal isn't done, and that goes on by itself, waits for that (githost#1155)", () => {
  const waits = { since: 66, started: null, on: [], until: null } as const;
  const asleep = { state: "asleep", since: 90 } as const;
  const wake = { ...waits, until: 99 };
  assert.deepEqual(is({ goal: IDLE, waits: wake }), ["waiting", null, 66]);
  assert.equal(is({ goal: IDLE, waits: wake, session: asleep })[0], "waiting");
  const command = { ...waits, started: { count: 1, kind: "command" } } as const;
  assert.deepEqual(is({ goal: IDLE, waits: command }), ["waiting", null, 66]);
  // The command went with its machine, and nothing wakes a session that's over.
  assert.deepEqual(is({ goal: IDLE, waits: command, session: asleep }), [
    "goal-not-done",
    "idle",
    50,
  ]);
  const over = { state: "none", since: 90 } as const;
  assert.equal(
    is({ goal: IDLE, waits: wake, session: over, turn: undefined })[0],
    "goal-not-done",
  );
  // A word that asked for nothing brings nobody back to it.
  assert.deepEqual(is({ goal: IDLE, waits: { ...waits, on: ["message"] } }), [
    "goal-not-done",
    "idle",
    50,
  ]);
});

void test("one that stopped for now while agents it started work needs nobody, and hasn't left off (githost#1164)", () => {
  assert.deepEqual(is({ goal: IDLE, teamWorks: true }), [
    "goal-not-done",
    null,
    50,
  ]);
  assert.deepEqual(is({ goal: IDLE, teamWorks: false }), [
    "goal-not-done",
    "idle",
    50,
  ]);
  const at = (over: Partial<StandingFacts<number>>) => {
    const s = standsOf(facts({ goal: IDLE, ...over }), NOW);
    return [s.teamWorks, standingWords(s, ADA).says];
  };
  assert.deepEqual(at({ teamWorks: true }), [
    true,
    "stopped for now, while agents it started work",
  ]);
  // Not known is said as that, and claims neither.
  assert.deepEqual(at({}), [null, "stopped with its goal still open"]);
  // In a turn itself, what its team does changes nothing of it.
  assert.deepEqual(at({ teamWorks: true, turn: IN_TURN }), [
    null,
    "is working",
  ]);
});

void test("one at work on something else says that it hasn't read its goal (githost#1130)", () => {
  const at = (over: Partial<StandingFacts<number>>) => {
    const s = standsOf(facts({ unread: true, ...over }), NOW);
    return [s.unread, standingWords(s, ADA).says];
  };
  assert.deepEqual(at({ turn: IN_TURN }), [
    true,
    "is working, and hasn't read its goal yet",
  ]);
  assert.deepEqual(at({}), [false, "is resting"]);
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
  const ask = { who: ADA, since: 55, holds: false, endsByItself: false };
  assert.deepEqual(is({ ask }), ["asking", "asks", 55]);
  assert.deepEqual(is({ ask, turn: IN_TURN }), ["working", "asks", 60]);
  assert.deepEqual(is({ ask: { ...ask, holds: true }, turn: IN_TURN }), [
    "asking",
    "asks",
    55,
  ]);
  assert.deepEqual(is({ ask: { ...ask, endsByItself: true } }), [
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
  assert.deepEqual(is({ ...hold("budget"), stopped: { at: 80 } }), [
    "stopped",
    null,
    80,
  ]);
  assert.equal(is({ stopped: { at: 80 }, retired: { at: 85 } })[0], "retired");
  // A try githost has set, or a move to another computer, is a wait. A limit somebody could raise is theirs meanwhile.
  const lost = { cause: "machine-lost", since: 70 } as const;
  assert.equal(is({ hold: { ...lost, until: 99 } })[0], "goes-on");
  assert.equal(is({ hold: { ...lost, until: null } })[0], "stuck");
  // Its computer is offline: it goes on when that's back.
  const offline = { ...lost, until: null, passes: true } as const;
  assert.equal(is({ hold: offline })[0], "goes-on");
  // Whoever it asked can answer meanwhile, and what stops it for good comes before that.
  const ask = { who: ADA, since: 60, holds: true, endsByItself: false };
  assert.equal(is({ hold: offline, ask })[0], "asking");
  assert.equal(is({ hold: { ...lost, until: null }, ask })[0], "stuck");
  // What was to come hasn't: somebody has to look, whatever the row still says.
  const late = facts({ hold: { ...lost, until: 99 } });
  assert.equal(standsOf(late, 98 + LATE_MS).is, "goes-on");
  assert.equal(standsOf(late, 99 + LATE_MS).is, "stuck");
  const month = { cause: "machine-limit", since: 70, until: 99 } as const;
  assert.deepEqual(is({ hold: month }), ["stuck", "stuck", 70]);
  assert.equal(
    standingWords(standsOf(facts({ hold: month }), 80), null).label,
    "At its machine limit",
  );
});

void test("a reader who isn't told what keeps it from running reads that, and never that it ended", () => {
  const session = { state: "none", since: null } as const;
  assert.deepEqual(is({ unavailable: true, session, turn: undefined }), [
    "unavailable",
    null,
    null,
  ]);
  assert.equal(is({ unavailable: true, retired: { at: 85 } })[0], "retired");
});

void test("not getting messages comes before its goal, and a wait for its own work before resting", () => {
  assert.deepEqual(is({ goal: IDLE, unheardSince: 65 }), [
    "unheard",
    "unheard",
    65,
  ]);
  // Asleep, nothing it's sent is refused: a message wakes it.
  const session = { state: "asleep", since: 90 } as const;
  assert.equal(is({ unheardSince: 65, session })[0], "resting");
});

void test("what it waits for is said as far as it's known, and what it started ends with its machine", () => {
  const waits = { since: 66, started: null, on: [], until: null };
  const command = { ...waits, started: { count: 1, kind: "command" } } as const;
  const label = (over: Partial<StandingFacts<number>>) =>
    standingWords(standsOf(facts(over), NOW), ADA).label;
  assert.deepEqual(is({ waits: command }), ["waiting", null, 66]);
  assert.equal(label({ waits: command }), "Running a command");
  assert.equal(label({ waits: { ...waits, on: ["review"] } }), "Waiting");
  // Its review is somebody's: named where the reader is told, and never somebody it can't go on without.
  const review = facts({ waits: { ...waits, on: ["review"], who: 8 } });
  const reviewed = standsOf(review, NOW);
  assert.deepEqual([reviewed.is, reviewed.need], ["waiting", null]);
  assert.equal(standingWords(reviewed, ADA, "ines").label, "Waiting for ines");
  assert.equal(standingWords(reviewed, 8).label, "Waiting for you");
  assert.equal(standingWords(reviewed, ADA).label, "Waiting");
  // Nobody to name, and still the kind of thing it is, where it's one (githost#1178).
  const says = (on: readonly string[]) =>
    standingWords(standsOf(facts({ waits: { ...waits, on } }), NOW), ADA).says;
  assert.equal(says(["review"]), "is waiting for a review");
  assert.equal(
    says(["message", "mention"]),
    "is waiting for a word from somebody",
  );
  assert.equal(
    says(["review", "check"]),
    "is waiting for somebody or something else",
  );
  assert.equal(says(["watch"]), "is waiting for somebody or something else");
  assert.equal(is({ waits })[0], "resting");
  const session = { state: "asleep", since: 90 } as const;
  assert.equal(is({ waits: command, session })[0], "resting");
  assert.equal(is({ waits: { ...waits, until: 99 }, session })[0], "waiting");
  // Not known, a goal that's still worked on tells of a wait and not of what for.
  assert.equal(label({ waits: undefined }), "Waiting");
  assert.equal(label({ waits: undefined, goal: null }), "Resting");
});

void test("a fact that isn't known never gives an answer that no known value would give", () => {
  const wait = { since: 66, started: null, on: ["review"], until: null };
  const wake = { ...wait, on: [], until: 99 };
  const started = { count: 1, kind: "command" } as const;
  const command = { ...wait, on: [], started };
  const known = {
    turn: [
      { in: true, since: 60 },
      { in: false, since: 50 },
    ],
    unheardSince: [null, 65],
    writtenSince: [true, false],
    waits: [null, wait, wake, command],
  } as const;
  const goals = [null, IDLE, facts({}).goal, { ...IDLE, state: "says_done" }];
  const states = [
    "starting",
    "running",
    "asleep",
    "none",
    "unbegun",
    "never",
  ] as const;
  const goalsKnown = goals as StandingFacts<number>["goal"][];
  const names = ["turn", "unheardSince", "writtenSince", "waits"] as const;
  for (const goal of goalsKnown)
    for (const state of states)
      for (const turn of known.turn)
        for (const unheardSince of known.unheardSince)
          for (const writtenSince of known.writtenSince)
            for (const waits of known.waits) {
              const all = facts({
                goal,
                session: { state, since: 20 },
                turn,
                unheardSince,
                writtenSince,
                waits,
              });
              for (const name of names) {
                const without = standsOf({ ...all, [name]: undefined }, NOW).is;
                const could = known[name].map(
                  (v) => standsOf({ ...all, [name]: v }, NOW).is,
                );
                assert.ok(could.includes(without), `${name}: ${without}`);
              }
              const untold = standsOf({ ...all, goal: undefined }, NOW).is;
              const could = goalsKnown.map(
                (v) => standsOf({ ...all, goal: v }, NOW).is,
              );
              assert.ok(could.includes(untold), `goal: ${untold}`);
            }
});

void test("with no session: starting, ended, or never begun", () => {
  const at = (state: "starting" | "none" | "unbegun" | "never") =>
    is({ session: { state, since: 30 }, turn: undefined })[0];
  assert.deepEqual(
    [at("starting"), at("none"), at("unbegun"), at("never")],
    ["starting", "ended", "didnt-start", "not-started"],
  );
});

void test("only whoever it waits for reads that it waits for them", () => {
  const ask = { who: ADA, since: 55, holds: true, endsByItself: false };
  const asks = standsOf(facts({ ask }), NOW);
  assert.equal(standingWords(asks, ADA).label, "Waiting for you");
  assert.equal(standingWords(asks, 8).label, "Waiting for somebody");
  assert.equal(standingWords(asks, null).label, "Waiting for somebody");
  assert.equal(standingWords(asks, 8, "ada").label, "Waiting for ada");
  const idle = standingWords(standsOf(facts({ goal: IDLE }), NOW), ADA);
  assert.equal(idle.label, "Goal open");
  assert.equal(idle.says, "stopped with its goal still open");
  // Whoever set it can say whether that's done, once no agent under it is at work (githost#1199).
  const alone = standsOf(facts({ goal: IDLE, teamWorks: false }), NOW);
  assert.equal(standingWords(alone, ADA).label, "Waiting for you");
  assert.equal(standingWords(alone, 8).label, "Goal open");
});
