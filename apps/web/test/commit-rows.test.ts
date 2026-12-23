import assert from "node:assert/strict";
import { test } from "node:test";
import type { Commit } from "../src/lib/api.ts";
import { commitRows } from "../src/lib/code/commit-rows.ts";

const by = { name: "scout", email: "scout@agents.invalid", at: 1 };
const commit = (message: string, more: Partial<Commit> = {}): Commit => ({
  oid: "a".repeat(40),
  parents: [],
  author: by,
  committer: by,
  message,
  pushedBy: { agent: "lead", at: 1, ref: "refs/heads/main" },
  ...more,
});
const squash = commit("Sort by date (#21)\n\nWhy.", { landedPull: 21 });
const straight = commit("Fix a typo", { straight: true });

void test("a squash's title leaves out the number linked beside it, and no other", () => {
  const titles = commitRows([
    squash,
    commit("Undo it (#20)", { landedPull: 21 }),
    commit("Sort by date (#21)"),
  ]).map((r) => r.title);
  assert.deepEqual(titles, [
    "Sort by date",
    "Undo it (#20)",
    "Sort by date (#21)",
  ]);
});

void test("only what a pull request merged as, pushed to this branch, was merged by its pusher", () => {
  const onTopic = { agent: "scout", at: 1, ref: "refs/heads/topic" };
  const merged = (c: Commit, branch?: string): boolean | undefined =>
    commitRows([c], branch)[0]?.merged;
  assert.equal(merged(squash, "refs/heads/main"), true);
  assert.equal(merged(squash, "main"), true);
  assert.equal(merged(squash, "refs/heads/release"), false);
  assert.equal(merged(squash), false);
  // Brought in by a merge, or fast-forwarded: its pusher pushed the pull request's branch.
  assert.equal(merged({ ...squash, landedIn: "b".repeat(40) }, "main"), false);
  assert.equal(merged({ ...squash, pushedBy: onTopic }, "main"), false);
  assert.equal(merged(straight, "main"), false);
});

void test("no pull request is said only where more of the page came by one", () => {
  const said = (...commits: Commit[]): number =>
    commitRows(commits, "main").filter((r) => r.noPull).length;
  assert.equal(said(squash, squash, straight), 1);
  assert.equal(said(squash, straight), 0);
  assert.equal(said(squash, straight, straight), 0);
  assert.equal(said(straight, straight), 0);
});
