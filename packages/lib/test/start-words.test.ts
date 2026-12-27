import assert from "node:assert/strict";
import { test } from "node:test";
import {
  afterBrief,
  newestWords,
  ownWords,
  withBrief,
  withEarlierStart,
  wordsOfStarter,
} from "../src/start-words.ts";

void test("the goal's brief comes first and the newest words last, which a page can show alone (githost#913)", () => {
  for (const both of [
    withBrief("Carry on.", "Do only step 1 now."),
    withBrief("Carry on.", "Do only step 1 now.", true),
    afterBrief("Carry on.", "Do only step 1 now."),
  ]) {
    assert.ok(both !== null);
    assert.ok(both.indexOf("Do only step 1 now.") < both.indexOf("Carry on."));
    assert.equal(newestWords(both), "Carry on.");
  }
});

void test("a brief somebody else wrote says so", () => {
  assert.match(withBrief("Go.", "Cut it.", true) ?? "", /whoever set it/);
  assert.doesNotMatch(withBrief("Go.", "Cut it.") ?? "", /whoever set it/);
});

void test("whoever starts it on somebody else's brief is given back what they said themselves", () => {
  // Whatever the brief says, marks and all.
  for (const mark of [
    "Said now, with this start:",
    "Said of the goal since:",
  ]) {
    const theirs = "Cut it.\n\n" + mark + "\n\nOr not.";
    const both = withBrief("Go.", theirs, true) ?? "";
    assert.equal(ownWords(both), "Go.");
    assert.equal(ownWords(withEarlierStart(both)), "Go.");
    assert.equal(ownWords(afterBrief("Go.", theirs, true)), "Go.");
  }
  const own = withBrief("Go.", "Cut it.") ?? "";
  assert.equal(ownWords(own), own);
  assert.equal(ownWords("Go."), "Go.");
});

void test("with one of the two, that's all there is", () => {
  assert.equal(withBrief("Carry on.", null), "Carry on.");
  assert.equal(withBrief(null, "Cut the rows."), "Cut the rows.");
  assert.equal(withBrief(" \n", "Cut the rows."), "Cut the rows.");
  assert.equal(withBrief(null, null), null);
  assert.equal(afterBrief("Not yet: no.", null), "Not yet: no.");
  assert.equal(newestWords("Carry on."), "Carry on.");
});

void test("an earlier start's words are said once to be somebody else's, however many starts carry them", () => {
  const once = withEarlierStart("Try the tides.");
  assert.match(once, /somebody else/);
  assert.equal(withEarlierStart(once), once);
  assert.equal(newestWords(once), "Try the tides.");
});

void test("only their own words are quoted as what somebody asked (githost/githost#1156)", () => {
  assert.equal(wordsOfStarter("Try the tides."), "Try the tides.");
  assert.equal(
    wordsOfStarter(withBrief("Carry on.", "Cut the rows.", true) ?? ""),
    "Carry on.",
  );
  assert.equal(wordsOfStarter(withEarlierStart("Try the tides.")), null);
  // A brief somebody else wrote may have the mark in its own words: none of it is quoted as the starter's.
  const theirs = withBrief("Begin.", "Cut the rows.") ?? "";
  assert.match(theirs, /Said now, with this start/);
  assert.equal(wordsOfStarter(withBrief("Go.", theirs, true) ?? ""), "Go.");
});
