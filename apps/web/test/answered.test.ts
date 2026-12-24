// lib/answered.ts: a pull request that's back with whoever asked for changes says how they were answered (githost#157).
import assert from "node:assert/strict";
import { test } from "node:test";
import { answeredTo } from "../src/lib/answered.ts";
import type { PullReview } from "../src/lib/collab.ts";

const at = (minute: number): string =>
  `2026-12-24T08:${String(minute).padStart(2, "0")}:00Z`;
const review = (
  login: string,
  state: PullReview["state"],
  minute = 10,
  body: string | null = null,
): PullReview => ({
  id: minute,
  user: { login, type: "User" },
  body,
  state,
  commit_id: "a",
  submitted_at: at(minute),
  revision: 1,
});
/** A comment, or one on a line: what's read of either is the same. */
const comment = (login: string, minute: number) => ({
  id: minute,
  user: { login, type: "User" as const },
  created_at: at(minute),
});
const asked = [review("mara", "CHANGES_REQUESTED")];
const none = { comments: [], lines: [] };

void test("the changes somebody asked for were answered in words, with commits, or both", () => {
  const words = {
    reviews: asked,
    // Before the review, somebody else's, and then the author's: the first of theirs is the reply.
    comments: [
      comment("lead", 5),
      comment("sam", 11),
      comment("lead", 13),
      comment("lead", 14),
    ],
    lines: [],
  };
  assert.deepEqual(answeredTo("mara", "lead", "a", words), {
    reply: "issuecomment-13",
    pushed: false,
  });
  assert.deepEqual(answeredTo("mara", "lead", "b", words), {
    reply: "issuecomment-13",
    pushed: true,
  });
  assert.deepEqual(
    answeredTo("mara", "lead", "b", { reviews: asked, ...none }),
    {
      reply: undefined,
      pushed: true,
    },
  );
});

void test("a reply on a line, or in a review with words, is one too", () => {
  const reviews = [
    ...asked,
    review("lead", "COMMENTED", 11),
    review("lead", "COMMENTED", 15, "Words"),
  ];
  assert.equal(
    answeredTo("mara", "lead", "a", { reviews, ...none })?.reply,
    "pullrequestreview-15",
  );
  assert.equal(
    answeredTo("mara", "lead", "a", {
      reviews,
      comments: [],
      lines: [comment("lead", 12)],
    })?.reply,
    "discussion_r12",
  );
});

void test("only to whoever still asks for changes", () => {
  // A comment of theirs after it takes nothing back.
  assert.notEqual(
    answeredTo("mara", "lead", "a", {
      reviews: [...asked, review("mara", "COMMENTED", 11)],
      ...none,
    }),
    undefined,
  );
  // Approved since, taken back, somebody else's, or nobody signed in.
  for (const state of ["APPROVED", "DISMISSED"] as const)
    assert.equal(
      answeredTo("mara", "lead", "a", {
        reviews: [...asked, review("mara", state, 11)],
        ...none,
      }),
      undefined,
    );
  for (const me of ["sam", undefined])
    assert.equal(
      answeredTo(me, "lead", "a", { reviews: asked, ...none }),
      undefined,
    );
});
