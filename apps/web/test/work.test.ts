// An agent's work as its page lists it (lib/account/work.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { GitEvent } from "../src/lib/api.ts";
import { workOf } from "../src/lib/account/work.ts";

const on17 = {
  cursor: "",
  repo: "harbor/host",
  agent: "harbor/lead",
  kind: "agent",
  number: 17,
  pull: true,
} as const;
const untitledApproval: GitEvent = {
  ...on17,
  id: 1,
  at: 1,
  type: "pull_request_review",
  action: "submitted",
  state: "APPROVED",
  title: "",
  body: null,
};
const merge: GitEvent = {
  ...on17,
  id: 2,
  at: 2,
  type: "pull_request",
  action: "closed",
  merged: true,
  title: "Count rows",
};

void test("a pull it approved and merged is one row, Merged", () => {
  assert.deepEqual(
    workOf([untitledApproval, merge]).map((r) => [r.kind, r.title]),
    [["Merged", "Count rows"]],
  );
});

void test("an approval that came without its pull's title takes it from another row", () => {
  assert.deepEqual(
    workOf([untitledApproval, { ...merge, action: "reopened" }]).map((r) => [
      r.kind,
      r.title,
      r.number,
    ]),
    [
      ["Reopened", "Count rows", 17],
      ["Approved", "Count rows", 17],
    ],
  );
});

void test("with no title anywhere, the number names it", () => {
  assert.equal(workOf([untitledApproval])[0]?.title, "#17");
});

void test("a comment it wrote is quoted in plain words, and opens whole in its Markdown", () => {
  const saying = (body: string): GitEvent => ({
    ...on17,
    id: 3,
    at: 3,
    type: "issue_comment",
    action: "created",
    title: "Count rows",
    body,
  });
  const row = (body: string) => {
    const [r] = workOf([saying(body)]);
    return [r?.kind, r?.said, r?.whole];
  };
  assert.deepEqual(row("**Tried on** the 40 oldest `orders`."), [
    "Said",
    "Tried on the 40 oldest orders.",
    undefined,
  ]);
  const two = "**Tried on** the 40 oldest orders.\n\n- none failed";
  assert.deepEqual(row(two), ["Said", "Tried on the 40 oldest orders.", two]);
});

void test("a branch it deleted says so once, and what it pushed there before says nothing", () => {
  const ref = (at: number, branch: string, now = "a".repeat(40)): GitEvent => ({
    cursor: "",
    repo: "harbor/host",
    agent: "harbor/lead",
    kind: "agent",
    id: at,
    at,
    type: "ref.updated",
    ref: `refs/heads/${branch}`,
    old: null,
    new: now,
    title: null,
    reason: "push",
  });
  const gone = "0".repeat(40);
  const rows = (events: GitEvent[]) =>
    workOf(events).map((r) => [r.kind, r.title, r.times, r.href]);
  const main = ["Pushed", "main", 1, "/harbor/host/commits?ref=main"];
  assert.deepEqual(
    rows([ref(1, "main"), ref(2, "try-1"), ref(3, "try-1", gone)]),
    [["Deleted", "try-1", 1, "/harbor/host/branches"], main],
  );
  assert.deepEqual(
    rows([
      ref(1, "main"),
      ref(2, "try-1"),
      ref(3, "try-1", gone),
      ref(4, "try-2", gone),
      ref(5, "try-3", gone),
    ]),
    [["Deleted", "3 branches", 1, "/harbor/host/branches"], main],
  );
  // Pushed again since: it's there.
  assert.deepEqual(
    rows([ref(3, "try-1", gone), ref(4, "try-1")])[0]?.[0],
    "Pushed",
  );
});
