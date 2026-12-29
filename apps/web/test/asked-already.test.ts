// Whom somebody asked already, on the page where they ask for something new (lib/account/asked-of.ts,
// githost#1107): the agents Home lists and those it only counts, as one list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { askedOf } from "../src/lib/account/asked-of.ts";

type Led = Parameters<typeof askedOf>[0];
type Still = Parameters<typeof askedOf>[1][number];

const listed = (agentId: number, saidAt: number): Led["agents"][number] => ({
  agentId,
  saidAt,
  said: null,
  goal: null,
  heardYou: null,
  opened: null,
  unasked: null,
  pushed: null,
  asksYou: null,
  saysDone: null,
  ask: null,
  wroteBack: null,
  offline: null,
  onGithost: false,
  stopped: null,
  rests: null,
  since: [],
  left: null,
  team: null,
  working: true,
  inTurn: false,
  asleep: false,
  unstarted: false,
  noWay: false,
});
const still = (
  accountId: number,
  saidAt: number,
  state: "done" | "cleared",
): Still => ({
  accountId,
  saidAt,
  held: {
    state,
    sentence: "A page for the choir's concert",
    setBy: 1,
    setAt: 1,
    claim: null,
    lastCall: null,
    version: 1,
    idleSince: null,
  },
});

void test("one that finished days ago is named by when it last spoke, with what it was asked for", () => {
  const { shown, more } = askedOf(
    { agents: [listed(1, 30), listed(2, 10)], quietIds: [3, 4] },
    [still(3, 20, "done"), still(4, 5, "cleared")],
  );
  assert.deepEqual(
    shown.map((a) => [a.agentId, a.goal]),
    [
      [1, null],
      [3, "A page for the choir's concert"],
      [2, null],
      [4, null],
    ],
  );
  assert.equal(more, false);
});

void test("it says there are more past the five, and where some couldn't be read", () => {
  const six = [1, 2, 3, 4, 5, 6].map((n) => listed(n, n));
  const past = askedOf({ agents: six, quietIds: [] }, []);
  assert.deepEqual(
    past.shown.map((a) => a.agentId),
    [6, 5, 4, 3, 2],
  );
  assert.equal(past.more, true);
  assert.equal(askedOf({ agents: [], quietIds: [9] }, []).more, true);
  assert.equal(askedOf({ agents: [], quietIds: [] }, []).more, false);
});
