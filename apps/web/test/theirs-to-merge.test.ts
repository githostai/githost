import assert from "node:assert/strict";
import { test } from "node:test";
import { theirsToMerge } from "../src/lib/theirs-to-merge.ts";

type Asked = Parameters<typeof theirsToMerge>[0];
const CAN = { merge: true, write: true };
const READS = { merge: false, write: false };
const asked: Asked = {
  state: "open",
  merged: false,
  draft: false,
  mergeable: true,
  user: {
    login: "sam/boats",
    type: "Bot",
    agent_owner: { login: "sam", type: "User" },
  },
  waiting_on: { kind: "reviewers", logins: ["sam"] },
};

void test("merging is the answer to one's own agent, and only where nothing else is asked for", () => {
  assert.equal(theirsToMerge(asked, "sam", CAN), true);
  // It named nobody: it's still their own agent's.
  const unnamed: Asked = {
    ...asked,
    waiting_on: { kind: "reviewers", logins: [] },
  };
  assert.equal(theirsToMerge(unnamed, "sam", CAN), true);
  // Who can't merge, or whose agent it isn't, is asked for a review.
  assert.equal(theirsToMerge(asked, "sam", READS), false);
  assert.equal(theirsToMerge(asked, undefined, CAN), false);
  assert.equal(theirsToMerge(unnamed, "mara", CAN), false);
  const others: Asked = {
    ...asked,
    waiting_on: { kind: "reviewers", logins: ["mara"] },
  };
  assert.equal(theirsToMerge(others, "mara", CAN), false);
  assert.equal(theirsToMerge(others, "sam", CAN), false);
  for (const not of [
    { draft: true },
    { merged: true },
    { state: "closed" as const },
    { mergeable: false },
    { merge_queue_required: true },
    {
      merge_bypass: [
        {
          rule: "required_pull_request_reviews",
          reason: "approval required",
          scope: "pull" as const,
          hint: "",
        },
      ],
    },
    { waiting_on: { kind: "author" as const, logins: ["sam/boats"] } },
    { waiting_on: null },
  ])
    assert.equal(theirsToMerge({ ...asked, ...not }, "sam", CAN), false);
});

void test("an organization's agent is answered so by whoever it named", () => {
  const org: Asked = {
    ...asked,
    user: {
      ...asked.user,
      login: "harbor/tide-tables",
      agent_owner: { login: "harbor", type: "Organization" },
    },
    waiting_on: { kind: "reviewers", logins: ["mara"] },
  };
  assert.equal(theirsToMerge(org, "mara", CAN), true);
  assert.equal(
    theirsToMerge(
      { ...org, waiting_on: { kind: "reviewers", logins: [] } },
      "mara",
      CAN,
    ),
    false,
  );
});

void test("it's said from the first moment, while githost works out whether it merges, and never past a rule", () => {
  const checking = {
    rule: "unknown",
    reason: "checking mergeability",
    scope: "pull" as const,
    hint: "",
  };
  const soon: Asked = {
    ...asked,
    mergeable: null,
    merge_blockers: [checking],
  };
  const not = { merge: false, write: true };
  assert.equal(theirsToMerge(soon, "sam", not), true);
  assert.equal(theirsToMerge(soon, "sam", READS), false);
  const ruled: Asked = {
    ...soon,
    merge_blockers: [
      checking,
      { ...checking, rule: "required_pull_request_reviews" },
    ],
  };
  assert.equal(theirsToMerge(ruled, "sam", not), false);
});
