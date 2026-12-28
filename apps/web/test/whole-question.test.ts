// A question on Home, whole or cut (lib/home/whole-question.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { questionLine, questionShown } from "../src/lib/home/whole-question.ts";

const REPORT = "The camp page is pushed to `main` (camp/index.html only).";
const ASKS =
  "**Please check one date:** June 13, 2027 is a Sunday. Tell me which is right.";

void test("a report and its question are both shown, in the order they were written", () => {
  assert.deepEqual(
    questionShown(REPORT, { text: `${REPORT}\n\n${ASKS}`, paragraphs: 2 }),
    {
      line: undefined,
      text: `${REPORT}\n\n${ASKS}`,
      left: 0,
    },
  );
});

void test("a long one shows its beginning and how much is left, never without the question", () => {
  const long = "Background. ".repeat(60).trim();
  assert.deepEqual(
    questionShown(ASKS, {
      text: [ASKS, long, long].join("\n\n"),
      paragraphs: 3,
    }).left,
    1,
  );
  const last = questionShown(ASKS, {
    text: [long, long, ASKS].join("\n\n"),
    paragraphs: 3,
  });
  assert.equal(last.left, 2);
  assert.match(last.line ?? "", /^Please check one date/);
  // Its text was cut before it came here.
  assert.equal(questionShown(ASKS, { text: ASKS, paragraphs: 9 }).left, 8);
});

void test("one that came without the rest is quoted as before, and says nothing of what's left", () => {
  assert.deepEqual(questionShown("Feet or **meters**?", undefined), {
    line: "Feet or meters?",
    text: "Feet or meters?",
    left: 0,
  });
});

void test("a few sentences stay one line however long, and a list keeps its numbers", () => {
  const many = `${"The table is long. ".repeat(20)}Feet or meters?`;
  assert.equal(questionShown(many, { text: many, paragraphs: 1 }).line, many);
  const list = "Which one?\n1. Red\n2. Blue";
  assert.equal(questionShown(list, { text: list, paragraphs: 1 }).text, list);
});

void test("one line has all of the question, in plain words, though the quote of it was cut (githost#1160)", () => {
  const asks =
    "**Please check one date before parents see it:** the notes say \"Saturday, June 13\" for the parents' visit, but June 13, 2027 is a Sunday (June 12 is the Saturday). I've copied the notes as written, and nothing else on the page depends on it. Tell me which date is right and I'll change the line.";
  const whole = { text: `${REPORT}\n\n@mara ${asks}`, paragraphs: 2 };
  const { words, left } = questionLine(`… ${asks.slice(0, 200)}…`, whole);
  assert.match(
    words,
    /^@mara Please check one date before parents see it: the/,
  );
  assert.match(
    words,
    /Tell me which date is right and I'll change the line\.$/,
  );
  // Nobody takes the line for all that was written.
  assert.equal(left, 1);
  // Cut in the middle of the bold words, it's still found.
  assert.equal(questionLine(`${asks.slice(0, 30)}…`, whole).words, words);
  // With no whole, there's no more to give, and no count.
  const alone = questionLine(`${asks.slice(0, 200)}…`, undefined);
  assert.doesNotMatch(alone.words, /\*/);
  assert.equal(alone.left, 0);
});

void test("the paragraph that names the reader isn't always the one that asks: the line says how many it leaves out", () => {
  const named = "Both pages are **up**.";
  const whole = {
    text: `@mara ${named}\n\nThe first says June 12.\n\nWhich date is right?`,
    paragraphs: 3,
  };
  assert.deepEqual(questionLine(named, whole), {
    words: "Both pages are up.",
    left: 2,
  });
  assert.deepEqual(questionLine(`${named} Which date is right?`, whole), {
    words: "Both pages are up. Which date is right?",
    left: 1,
  });
  // All there is.
  assert.equal(
    questionLine(named, { text: `@mara ${named}`, paragraphs: 1 }).left,
    0,
  );
});
