// A review given on a commit somebody has pushed past says so (lib/earlier-review.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pushedSince, reviewSaid } from "../src/lib/earlier-review.ts";

const pull = { head: "b".repeat(40), revision: 3 };
const old = "a".repeat(40);

void test("on the newest commit, nothing is said of it", () => {
  assert.equal(
    pushedSince({ commit: pull.head, revision: 3 }, pull),
    undefined,
  );
  assert.equal(reviewSaid("Approved.", "APPROVE", undefined), "Approved.");
});

void test("on an earlier one, it counts the pushes since", () => {
  assert.equal(pushedSince({ commit: old, revision: 2 }, pull), "1 push since");
  assert.equal(
    pushedSince({ commit: old, revision: 1 }, pull),
    "2 pushes since",
  );
  assert.equal(
    pushedSince({ commit: old, revision: null }, pull),
    "it's been pushed to since",
  );
});

void test("an approval says it isn't for what's there now, and a request for changes keeps its own words", () => {
  const earlier = { at: "aaaaaaaa", since: "2 pushes since" };
  assert.match(
    reviewSaid("Approved.", "APPROVE", earlier),
    /^Approved, but at an earlier commit, aaaaaaaa: 2 pushes since\./,
  );
  assert.match(
    reviewSaid("Feedback sent.", "REQUEST_CHANGES", earlier),
    /^Feedback sent\. It's on an earlier commit/,
  );
});
