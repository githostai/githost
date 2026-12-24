// lib/answered.ts: a pull request that's back with whoever asked for changes says how they were answered (githost#157).
import assert from "node:assert/strict";
import { test } from "node:test";
import { answeredTo } from "../src/lib/answered.ts";
import type { PullReview } from "../src/lib/collab.ts";

const review = (
  login: string,
  state: PullReview["state"],
  commit_id: string,
): PullReview => ({
  id: 1,
  user: { login, id: 1, type: "User" },
  body: null,
  state,
  commit_id,
  submitted_at: "2026-12-24T08:00:00Z",
  revision: 1,
});

void test("the changes somebody asked for were answered in words, or with commits", () => {
  const asked = [review("mara", "CHANGES_REQUESTED", "a")];
  assert.equal(answeredTo("mara", "a", asked), "words");
  assert.equal(answeredTo("mara", "b", asked), "commits");
  // A comment of theirs after it takes nothing back.
  assert.equal(
    answeredTo("mara", "a", [...asked, review("mara", "COMMENTED", "a")]),
    "words",
  );
  // Approved since, taken back, somebody else's, or nobody signed in.
  for (const state of ["APPROVED", "DISMISSED"] as const)
    assert.equal(
      answeredTo("mara", "a", [...asked, review("mara", state, "a")]),
      undefined,
    );
  assert.equal(answeredTo("sam", "a", asked), undefined);
  assert.equal(answeredTo(undefined, "a", asked), undefined);
});
