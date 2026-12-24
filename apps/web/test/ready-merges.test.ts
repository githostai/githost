// lib/ready-merges.ts: a draft's button says that pressing it merges only where it does (githost#972).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Blocker } from "../src/lib/collab.ts";
import { readyMerges } from "../src/lib/ready-merges.ts";

const blocker = (rule: string, scope: Blocker["scope"] = "pull"): Blocker => ({
  rule,
  reason: rule,
  hint: "",
  scope,
});
const QUEUE = blocker("merge_queue", "you");
const DRAFT = {
  draft: true,
  auto_merge: {
    enabled_by: { login: "mara", id: 1, type: "User" as const },
    merge_method: "squash",
  },
  mergeable: true,
  merge_blockers: [blocker("draft")],
  merge_queue_required: false,
};

void test("marking a draft ready merges it where merging is on and nothing else holds it", () => {
  assert.equal(readyMerges(DRAFT), "merges");
  assert.equal(readyMerges({ ...DRAFT, draft: false }), null);
  assert.equal(readyMerges({ ...DRAFT, auto_merge: null }), null);
  // Its conflicts aren't known yet, or are.
  assert.equal(readyMerges({ ...DRAFT, mergeable: null }), null);
  assert.equal(readyMerges({ ...DRAFT, mergeable: false }), null);
  for (const rule of ["required_pull_request_reviews", "strict"])
    assert.equal(
      readyMerges({
        ...DRAFT,
        merge_blockers: [blocker("draft"), blocker(rule)],
      }),
      null,
      rule,
    );
});

void test("with a merge queue it joins the queue, though nobody can merge it directly and it's behind", () => {
  const queued = { ...DRAFT, merge_queue_required: true };
  assert.equal(
    readyMerges({
      ...queued,
      merge_blockers: [blocker("draft"), QUEUE, blocker("strict")],
    }),
    "queues",
  );
  assert.equal(
    readyMerges({
      ...queued,
      merge_blockers: [
        blocker("draft"),
        QUEUE,
        blocker("required_status_checks"),
      ],
    }),
    null,
  );
});
