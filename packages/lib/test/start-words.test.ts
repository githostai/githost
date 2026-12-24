import assert from "node:assert/strict";
import { test } from "node:test";
import { briefAfter, saidWithStart, withBrief } from "../src/start-words.ts";

void test("a start's own words come after the goal's brief, and a page can show them alone (githost#913)", () => {
  const both = withBrief("Carry on.", "Do only step 1 now.");
  assert.ok(both !== null);
  assert.ok(both.indexOf("Do only step 1 now.") < both.indexOf("Carry on."));
  assert.equal(saidWithStart(both), "Carry on.");
});

void test("with one of the two, that's all there is", () => {
  assert.equal(withBrief("Carry on.", null), "Carry on.");
  assert.equal(withBrief(null, "Cut the rows."), "Cut the rows.");
  assert.equal(withBrief(" \n", "Cut the rows."), "Cut the rows.");
  assert.equal(withBrief(null, null), null);
  assert.equal(saidWithStart("Carry on."), "Carry on.");
});

void test("a Not yet comes before the brief it's about, and shows whole", () => {
  const words = briefAfter("Not yet: the tests fail.", "Cut the rows.");
  assert.ok(words.startsWith("Not yet: the tests fail."));
  assert.equal(saidWithStart(words), words);
  assert.equal(briefAfter("Not yet: no.", null), "Not yet: no.");
});
