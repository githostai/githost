// What a list of who can be assigned says under an agent's name (lib/people-box/choices.ts, githost#1122).
import assert from "node:assert/strict";
import { test } from "node:test";
import { choiceWords } from "../src/lib/people-box/choices.ts";

const one = { login: "harbor/scout", agent: true, here: false };

void test("it says what was asked, by whom, and why it couldn't start", () => {
  const asked = { words: "Mend the links", yours: true };
  assert.equal(choiceWords({ ...one, asked }), "You asked: Mend the links");
  assert.equal(
    choiceWords({ ...one, asked: { ...asked, yours: false } }),
    "Asked for: Mend the links",
  );
  assert.equal(
    choiceWords({ ...one, asked, held: "budget spent" }),
    "Budget spent. You asked: Mend the links",
  );
  assert.equal(choiceWords({ ...one, held: "stopped" }), "Stopped.");
});

void test("it says nothing of somebody this reader may be told nothing of", () => {
  assert.equal(choiceWords(one), "");
  assert.equal(choiceWords(undefined), "");
});
