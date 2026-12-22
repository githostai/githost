// What the review form says of a pending review: the commit it was begun on, once the pull request has changed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { summaryOf, type PendingReview } from "../src/lib/collab.ts";

const review = (commit_id: string | null): PendingReview => ({
  review: { id: 7, body: null, commit_id },
  comments: [],
});

void test("a pending review names the commit it was begun on only where that isn't the one shown", () => {
  assert.equal(summaryOf(null, "new"), null);
  assert.deepEqual(summaryOf(review("old"), "new"), {
    id: 7,
    comments: 0,
    begun: "old",
  });
  for (const on of ["new", "", null])
    assert.equal(summaryOf(review(on), "new")?.begun, undefined);
});
