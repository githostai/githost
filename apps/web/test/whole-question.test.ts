// A question on Home, whole or cut (lib/home/whole-question.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { questionShown } from "../src/lib/home/whole-question.ts";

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
