import assert from "node:assert/strict";
import { test } from "node:test";
import { waitOf, type WaitInput } from "../src/lib/pull-row.ts";

const approved: WaitInput = {
  open: true,
  author: "harbor/scout",
  authorShown: "scout",
  base: "main",
  waitingOn: { kind: "merger", logins: ["mara"] },
  conflict: false,
  queued: null,
  failing: [],
  me: "mara",
  canReview: true,
};

void test("a list's row calls an approved pull request ready only once its checks are done", () => {
  assert.equal(
    waitOf({ ...approved, checks: "passing" })?.text,
    "You can merge",
  );
  // None reported, or not the reader's to know: nothing to hold it for.
  assert.equal(waitOf({ ...approved, checks: null })?.text, "You can merge");
  assert.equal(waitOf(approved)?.text, "You can merge");
  const running = waitOf({ ...approved, checks: "pending" });
  assert.equal(running?.text, "Approved, but its checks haven't finished");
  assert.equal(running.mine, false);
  assert.equal(
    waitOf({ ...approved, me: "bo", checks: "failing" })?.text,
    "Approved, but a check didn't succeed",
  );
});

void test("a check still running changes nothing where the pull request waits on somebody else", () => {
  assert.equal(
    waitOf({
      ...approved,
      waitingOn: { kind: "reviewers", logins: ["mara"] },
      checks: "pending",
    })?.text,
    "Review requested from you",
  );
});
