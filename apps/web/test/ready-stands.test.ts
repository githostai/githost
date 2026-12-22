// What stays under Ready for you once it's read, and what its line says (githost#793).
import assert from "node:assert/strict";
import { test } from "node:test";
import { standing, stillReady, unaddressed } from "../src/lib/ready.ts";

void test("ready is unread, or read with somebody still waiting", () => {
  assert.equal(stillReady({ unread: true, asks: null }), true);
  assert.equal(stillReady({ unread: false, asks: "review" }), true);
  assert.equal(stillReady({ unread: false, asks: null }), false);
});

void test("a line says what still stands only where its reason no longer does", () => {
  const says = (reason: string, asks: string | null) =>
    standing({ reason, asks });
  // The reason says it, with its sender's name.
  assert.equal(says("review_requested", "review"), undefined);
  assert.equal(says("team_mention", "mention"), undefined);
  // Somebody commented since: they aren't who asked, so nobody is named.
  assert.equal(says("comment", "review"), "Your review is asked for");
  assert.equal(says("comment", "mention"), "You were asked here");
  assert.equal(says("author", "approved"), "Approved, and yours to merge");
  assert.equal(says("comment", null), undefined);
  // One the page has no words for says itself as it did.
  assert.equal(says("state_change", "ask"), undefined);
});

void test("a question is quoted without its reader's own name in front, and keeps it where it's about them", () => {
  const said = (text: string) => unaddressed(text, "ada");
  assert.equal(said("@ada, which gauge?"), "Which gauge?");
  assert.equal(said("@Ada: which gauge?"), "Which gauge?");
  assert.equal(said("@ada - which gauge?"), "Which gauge?");
  for (const kept of [
    "@ada is right about the gauge.",
    "@ada-2, which gauge?",
    "@ada/scout, which gauge?",
    "@ada,",
    "Which gauge, @ada?",
  ])
    assert.equal(said(kept), kept);
  assert.equal(unaddressed("@ada, hi", undefined), "@ada, hi");
});
