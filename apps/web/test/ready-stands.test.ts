// What stays under Ready for you once it's read, and what its line says (githost#793).
import assert from "node:assert/strict";
import { test } from "node:test";
import { forYou, standing, stillReady, unaddressed } from "../src/lib/ready.ts";

void test("ready is unread, or read with somebody still waiting", () => {
  assert.equal(stillReady({ unread: true, asks: null }), true);
  assert.equal(stillReady({ unread: false, asks: "review" }), true);
  assert.equal(stillReady({ unread: false, asks: null }), false);
});

void test("an assignment is for them while it asks something, and news once it doesn't (githost#793)", () => {
  const is = (reason: string, asks: string | null, tier = "ready_for_you") =>
    forYou({ tier, reason, asks });
  assert.equal(is("assign", "assigned"), true);
  // Its issue closed, or somebody commented where they're assigned: nobody assigned them just now.
  assert.equal(is("assign", null), false);
  // Asked for a review where they're assigned too, it's theirs.
  assert.equal(is("assign", "review"), true);
  assert.equal(is("mention", null), true);
  assert.equal(is("comment", null, "in_it"), false);
});

void test("a line says what still stands only where its reason no longer does", () => {
  const says = (reason: string, asks: string | null, answer_awaited = false) =>
    standing({ reason, asks, answer_awaited });
  // The reason says it, with its sender's name.
  assert.equal(says("review_requested", "review"), undefined);
  assert.equal(says("team_mention", "mention"), undefined);
  // Somebody commented since: they aren't who asked, so nobody is named.
  assert.equal(says("comment", "review"), "Your review is asked for");
  assert.equal(says("comment", "mention"), "You were asked here");
  assert.equal(says("assign", "mention"), "You were asked here");
  // Whoever wrote last is who asked, on an issue assigned to them too: the line names them (githost#793).
  assert.equal(says("assign", "mention", true), undefined);
  assert.equal(says("comment", "mention", true), undefined);
  // They wait on an answer, and a review is what's asked first.
  assert.equal(says("comment", "review", true), "Your review is asked for");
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
