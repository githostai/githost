// The words of the goals on a timeline's page (goals-given.ts): matched to the acts that gave them, in one read or
// none, and an act left as it was wherever its reader may not have them.
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Goal from "@githost/auth/goal";
import { HttpError } from "@githost/lib/http-error";
import type { Timeline } from "@githost/repo/tenant";
import { goalsGiven, type ReadHistory } from "../src/goals-given.ts";

const act = (
  id: string,
  at: number,
  before: Record<string, number | string> | null,
  after: Record<string, number | string>,
  what = "goal",
): Timeline.Event => ({
  id,
  at,
  agentId: 9,
  kind: "act",
  act: id,
  what,
  by: null,
  admin: false,
  session: null,
  why: null,
  before,
  after,
});

const set = (
  seq: number,
  version: number,
  sentence: string,
): Goal.ActShown => ({
  kind: "set",
  seq,
  version,
  at: seq * 10,
  by: 1,
  goal: { sentence, body: "The brief", issue: null },
});

function historyOf(acts: readonly Goal.ActShown[], next: number | null = null) {
  const asked: Parameters<ReadHistory>[0][] = [];
  const read: ReadHistory = (q) => {
    asked.push(q);
    return Promise.resolve({ acts, newest: true, next });
  };
  return { read, asked };
}

const EVENTS = [
  act(
    "a5",
    50,
    { version: 2, state: "done" },
    { version: 3, state: "working" },
  ),
  act(
    "a4",
    40,
    { version: 2, state: "working" },
    { version: 2, state: "done" },
  ),
  act("a3", 30, null, { rank: 0 }, "stop"),
  act("a1", 10, null, { version: 1, state: "working" }),
];

void test("each act that gave a goal has its words, in one read; a call on one and any other act have none", async () => {
  const { read, asked } = historyOf([
    set(7, 3, "Third"),
    set(4, 2, "Second"),
    set(1, 1, "First"),
  ]);
  const { goals, unread } = await goalsGiven(read, EVENTS);
  assert.deepEqual(
    [...goals].map(([id, g]) => [id, g.sentence, g.place]),
    [
      ["a5", "Third", 7],
      ["a1", "First", 1],
    ],
  );
  assert.equal(unread, null);
  assert.deepEqual(asked, [{ before: null, set_at: 50, limit: 100 }]);
});

void test("a page that gave no goal reads nothing", async () => {
  const { read, asked } = historyOf([]);
  assert.equal((await goalsGiven(read, EVENTS.slice(1, 3))).goals.size, 0);
  assert.deepEqual(asked, []);
});

void test("a history that ends before the page's oldest goal says so", async () => {
  const short = await goalsGiven(
    historyOf([set(7, 3, "Third")], 7).read,
    EVENTS,
  );
  assert.deepEqual([...short.goals.keys()], ["a5"]);
  assert.match(short.unread ?? "", /without their words/);
  // There's more of it, and nothing here needs it.
  const all = [set(7, 3, "Third"), set(1, 1, "First")];
  assert.equal((await goalsGiven(historyOf(all, 1).read, EVENTS)).unread, null);
});

void test("a reader auth refuses sees the acts alone; an outage says the words couldn't be read", async () => {
  const failing =
    (status: number): ReadHistory =>
    () =>
      Promise.reject(new HttpError({ status, type: "x", message: "x" }));
  for (const status of [403, 404]) {
    const { goals, unread } = await goalsGiven(failing(status), EVENTS);
    assert.deepEqual([goals.size, unread], [0, null]);
  }
  const { goals, unread } = await goalsGiven(failing(503), EVENTS);
  assert.equal(goals.size, 0);
  assert.match(unread ?? "", /couldn't be read just now/);
});
