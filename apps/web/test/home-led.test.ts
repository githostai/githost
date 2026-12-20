// The agents the viewer leads directly, on Home (lib/home/led.ts): every owner's as one list, whoever
// spoke last first; each with the goal it has, and why it stopped where it has.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Listing } from "@githost/repo/tenant";
import { LED_SHOWN, ledOf } from "../src/lib/home/led.ts";

const row = (
  accountId: number,
  saidAt: number,
  more: Partial<Listing.Listed> = {},
): Listing.Listed => ({
  accountId,
  login: `a${String(accountId)}`,
  name: "",
  createdAt: 1,
  path: "",
  depth: 0,
  creatorId: 1,
  headId: 1,
  created: 0,
  revokedAt: null,
  retiredAt: null,
  run: { state: "running", since: 1, session: "s" },
  goal: null,
  held: null,
  stop: null,
  incident: null,
  spend: null,
  choice: { model: null, effort: null, modelsAllowed: null, effortMax: null },
  machine: null,
  status: { id: accountId, text: "on it", issue: null, at: saidAt },
  changedAt: 0,
  saidAt,
  readyForYou: false,
  statusWithheld: false,
  budgetSpentAt: null,
  goalWithheld: false,
  creatorLeft: false,
  mayCall: false,
  ...more,
});
const one = (more: Partial<Listing.Listed>) =>
  ledOf([{ agents: [row(1, 5, more)], more: false }]).agents[0];

const held = (state: Listing.GoalState): Partial<Listing.Listed> => ({
  goal: "geo/orbit#4",
  held: {
    state,
    sentence: "Orders never fail",
    setBy: 1,
    setAt: 1,
    claim: null,
    lastCall: null,
    version: 1,
  },
});

void test("every owner's are one list, whoever spoke last first, and say when there are more", () => {
  const two = ledOf([
    { agents: [row(1, 10), row(2, 30)], more: false },
    { agents: [row(3, 20, { status: null })], more: false },
  ]);
  assert.deepEqual(
    two.agents.map((a) => [a.agentId, a.said?.text]),
    [
      [2, "on it"],
      [3, undefined],
      [1, "on it"],
    ],
  );
  assert.equal(two.more, false);
  assert.equal(ledOf([{ agents: [row(1, 1)], more: true }]).more, true);
  const many = Array.from({ length: LED_SHOWN + 1 }, (_, i) => row(i + 1, i));
  const cut = ledOf([{ agents: many, more: false }]);
  assert.equal(cut.agents.length, LED_SHOWN);
  assert.equal(cut.more, true);
});

void test("its goal is the sentence it was set, else the issue its session is on; a cleared one is none of the first", () => {
  assert.deepEqual(one(held("working"))?.goal, {
    goal: { text: "Orders never fail" },
    state: "open",
  });
  assert.equal(one(held("says_done"))?.goal?.state, "says_done");
  assert.equal(one(held("done"))?.goal?.state, "done");
  assert.deepEqual(one(held("cleared"))?.goal, {
    goal: { repo: "geo/orbit", number: 4 },
    state: "open",
  });
  assert.equal(one({})?.goal, null);
});

void test("one that stopped says why, and whether someone chose it; one at work or not getting messages doesn't", () => {
  assert.equal(one({})?.stopped, null);
  assert.equal(
    one({ run: { state: "unheard", since: 1, session: "s" } })?.stopped,
    null,
  );
  assert.deepEqual(
    one({ stop: { at: 3, by: "ines", why: "on hold" } })?.stopped,
    { why: "stopped by ines: on hold", chosen: true, since: 3 },
  );
  assert.deepEqual(one({ budgetSpentAt: 4 })?.stopped, {
    why: "its budget is spent",
    chosen: false,
    since: 4,
  });
});
