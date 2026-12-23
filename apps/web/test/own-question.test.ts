// What the card for an agent's own question sends, read back (src/lib/account/own-question.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { repliesIn } from "../src/lib/account/own-question.ts";

const form = (...fields: readonly (readonly [string, string])[]): FormData => {
  const f = new FormData();
  for (const [name, value] of fields) f.append(name, value);
  return f;
};

void test("each question's reply is its choices by place, the person's words, or both", () => {
  assert.deepEqual(
    repliesIn(
      form(
        ["asks", "3"],
        ["pick-0", "1"],
        ["words-0", " "],
        ["pick-1", "2"],
        ["pick-1", "0"],
        ["words-1", " and the docs "],
        ["words-2", "Neither"],
      ),
    ),
    {
      replies: [
        { picked: [1], words: null },
        { picked: [0, 2], words: "and the docs" },
        { picked: [], words: "Neither" },
      ],
      missing: null,
    },
  );
});

void test("a question with no answer is named, and Something else alone is none", () => {
  const read = repliesIn(
    form(["asks", "2"], ["pick-0", "0"], ["pick-1", ""], ["words-1", ""]),
  );
  assert.equal(read?.missing, 1);
});

void test("a form that isn't the card's is read as none", () => {
  assert.equal(repliesIn(form(["pick-0", "0"])), null);
  assert.equal(repliesIn(form(["asks", "9999"])), null);
  assert.equal(repliesIn(form(["asks", "1"], ["pick-0", "x"])), null);
});
