// lib/account/work-where.ts: where an agent's work is, from its pull requests and its pushes.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentPull } from "../src/lib/account/agent-pulls.ts";
import {
  aheadWords,
  sinceAsked,
  whereOf,
} from "../src/lib/account/work-where.ts";

type Events = Parameters<typeof whereOf>[1];
const MIN = 60_000;
const push = (
  at: number,
  branch: string,
  over: { repo?: string; new?: string | null; reason?: string } = {},
) =>
  ({
    type: "ref.updated",
    ref: `refs/heads/${branch}`,
    repo: "harbor/tides",
    old: null,
    new: "a",
    reason: "push",
    at,
    ...over,
  }) as Events[number];
const pull = (over: Partial<AgentPull>): AgentPull => ({
  repo: "harbor/tides",
  number: 12,
  title: "Turn over at midnight",
  state: "open",
  draft: false,
  createdAt: 10 * MIN,
  updatedAt: 10 * MIN,
  mergedAt: undefined,
  additions: 1,
  deletions: 1,
  files: 5,
  checks: undefined,
  failing: [],
  review: "none",
  conflicting: false,
  move: "nobody",
  moveBy: [],
  forViewer: false,
  ...over,
});

void test("nothing it did that the viewer can see is no line", () => {
  assert.equal(whereOf([], []), null);
  assert.equal(whereOf([pull({ state: "closed" })], []), null);
});

void test("the newest push it made, with its other repositories counted", () => {
  assert.deepEqual(
    whereOf([], [push(1, "a", { repo: "harbor/docs" }), push(2, "fix/x")]),
    {
      kind: "branch",
      repo: "harbor/tides",
      branch: "fix/x",
      at: 2,
      elsewhere: 1,
    },
  );
});

void test("a branch deleted since isn't where its work is, and one pushed again is", () => {
  // As the events have it: every digit a zero.
  const deleted = push(3, "fix/x", { new: "0".repeat(40) });
  assert.equal(whereOf([], [push(2, "fix/x"), deleted]), null);
  assert.equal(whereOf([], [deleted, push(4, "fix/x")])?.kind, "branch");
  // Another agent's branch, which it only deleted: its own push before is where its work is.
  assert.deepEqual(whereOf([], [push(1, "main"), deleted]), {
    kind: "branch",
    repo: "harbor/tides",
    branch: "main",
    at: 1,
    elsewhere: 0,
  });
  // A commit the reader isn't told of is a push all the same.
  assert.equal(whereOf([], [push(5, "fix/y", { new: null })])?.kind, "branch");
});

void test("its merge moves the base, and is said as the pull request", () => {
  const merged = pull({ state: "merged", mergedAt: 20 * MIN });
  const at = (ms: number) =>
    whereOf([merged], [push(20 * MIN + ms, "main")])?.kind;
  assert.equal(at(500), "pull");
  assert.equal(at(5 * MIN), "branch");
  assert.equal(
    whereOf([merged], [push(30 * MIN, "main", { reason: "merge" })])?.kind,
    "pull",
  );
});

void test("a comment on an old pull request doesn't hide newer work", () => {
  const talked = pull({ updatedAt: 90 * MIN });
  assert.equal(whereOf([talked], [push(30 * MIN, "fix/y")])?.kind, "branch");
  assert.equal(whereOf([talked], [push(9 * MIN, "fix/x")])?.kind, "pull");
});

void test("how far a branch is, in words that hold however it was merged", () => {
  const a = { base: "main", ahead: 3, capped: false, pull: null };
  assert.equal(aheadWords("fix/x", a), "3 commits there aren't on main.");
  assert.equal(
    aheadWords("fix/x", { ...a, ahead: 1 }),
    "1 commit there isn't on main.",
  );
  assert.equal(
    aheadWords("fix/x", { ...a, ahead: 1000, capped: true }),
    "1,000+ commits there aren't on main.",
  );
  assert.equal(
    aheadWords("fix/x", { ...a, ahead: 0 }),
    "All of it is on main.",
  );
  // Straight to the default branch: the line's lead says so ("Pushed straight to main"), once.
  assert.equal(aheadWords("main", a), "");
});

void test("with nothing given to show it's done, what it did since it was asked", () => {
  const tip = "b".repeat(40);
  const was = "a".repeat(40);
  const mine = (at: number, over: object = {}) => ({
    ...push(at, "main", { new: tip }),
    old: was,
    ...over,
  });
  assert.equal(sinceAsked([], [], 5), null);
  assert.equal(sinceAsked([], [mine(4)], 5), null, "before it was asked");
  // One push is its commit, which says what was asked for; more are compared with what was there before the first.
  assert.deepEqual(sinceAsked([], [mine(4), mine(6)], 5), {
    href: `/harbor/tides/commit/${tip}`,
    at: 6,
    on: { branch: "main", commit: { repo: "harbor/tides", oid: tip } },
  });
  const often = [mine(8, { old: "c".repeat(40) }), mine(6, { new: "c" })];
  assert.deepEqual(sinceAsked([], often, 5), {
    href: `/harbor/tides/compare?base=${was}&head=${tip}`,
    at: 8,
    on: { branch: "main", commit: { repo: "harbor/tides", oid: tip } },
  });
  // A new branch has nothing before its first push.
  assert.equal(
    sinceAsked([], [mine(6, { old: "0".repeat(40) }), mine(8)], 5)?.href,
    `/harbor/tides/commit/${tip}`,
  );
  assert.equal(sinceAsked([], [mine(6, { new: null })], 5), null, "taken back");
});

void test("a pull request since it was asked comes before the pushes that made it", () => {
  const opened = sinceAsked([pull({})], [push(11 * MIN, "fix/x")], 5);
  assert.deepEqual(opened, {
    href: "/harbor/tides/pull/12",
    at: 10 * MIN,
    on: { pull: "Turn over at midnight", merged: false },
  });
  const merged = pull({ state: "merged", createdAt: 1, mergedAt: 20 * MIN });
  assert.deepEqual(sinceAsked([merged], [], 5)?.on, {
    pull: "Turn over at midnight",
    merged: true,
  });
  assert.equal(sinceAsked([pull({ createdAt: 1 })], [], 5), null);
  assert.equal(sinceAsked([pull({ state: "closed" })], [], 5), null);
});
