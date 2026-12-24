import assert from "node:assert/strict";
import { test } from "node:test";
import { questionIn } from "../src/question.ts";

void test("the paragraph that ends in a question is the one to quote, else one with a question in it", () => {
  assert.equal(
    questionIn(["Shall I? I would.", "Which shop?", "Reply with one."]),
    "Which shop?",
  );
  assert.equal(
    questionIn(["Two dates.", "Which date? Then I'll write it.", "Bye."]),
    "Which date? Then I'll write it.",
  );
  assert.equal(questionIn(["**Which one?**", "Mine."]), "**Which one?**");
  assert.equal(
    questionIn(["See https://tides.example/list?page=2 for it."]),
    undefined,
  );
  assert.equal(questionIn([]), undefined);
});
