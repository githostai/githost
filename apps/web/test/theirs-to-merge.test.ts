import assert from "node:assert/strict";
import { test } from "node:test";
import {
  askAgain,
  nobodyCame,
  theirsToMerge,
} from "../src/lib/theirs-to-merge.ts";

type Asked = Parameters<typeof theirsToMerge>[0] &
  Parameters<typeof nobodyCame>[0];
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
  requested_teams: [],
  updated_at: "2026-12-29T10:00:00Z",
};

void test("an agent asked for a review comes first, until nobody has moved it for an hour (githost#1197)", () => {
  const at = (minutes: number): number =>
    Date.parse(asked.updated_at) + minutes * 60_000;
  const lead: Asked = {
    ...asked,
    waiting_on: { kind: "reviewers", logins: ["sam/lead"] },
  };
  const late = ["sam/lead"];
  assert.equal(theirsToMerge(lead, "sam", CAN), false);
  assert.equal(theirsToMerge(lead, "sam", CAN, late), true);
  assert.equal(theirsToMerge(lead, "mara", CAN, late), false);
  assert.deepEqual(nobodyCame(lead, at(59)), []);
  assert.deepEqual(nobodyCame(lead, at(60)), late);
  // A person who was asked may take a day over it.
  const both: Asked = {
    ...asked,
    waiting_on: { kind: "reviewers", logins: ["sam/lead", "mara"] },
  };
  assert.deepEqual(nobodyCame(both, at(600)), []);
  assert.equal(
    theirsToMerge(both, "sam", CAN, nobodyCame(both, at(600))),
    false,
  );
  assert.match(askAgain(["sam/lead", "sam/crew"]), /^@sam\/lead @sam\/crew /);
});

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
