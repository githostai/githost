import assert from "node:assert/strict";
import { test } from "node:test";
import { askInMessage, questionIn } from "../src/question.ts";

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
  // Without a mark, where nothing has one (githost#1160).
  const check =
    "Please check one date before parents see it: June 13 is a Sunday.";
  assert.equal(questionIn(["It's pushed.", check, "Bye."]), check);
  assert.equal(questionIn([check, "Which one?"]), "Which one?");
  assert.equal(
    questionIn(["Tell me which date is right.", "Thanks."]),
    "Tell me which date is right.",
  );
  for (const said of [
    "Let me know if you need anything.",
    "Please find it on the page.",
    "I'll check the date and tell you.",
  ])
    assert.equal(questionIn([said]), undefined, said);
});

void test("a long message that asks twice is quoted with both, else with a sign that there's more", () => {
  const long = "Here is where it stands. ".repeat(12);
  assert.equal(
    askInMessage(
      `${long}\n\nWhich shop?\n\nI'd take the first.\n\nWhat price?`,
    ),
    "Which shop? … What price?",
  );
  assert.equal(
    askInMessage(`${long}\n\nWhich shop?\n\nWhat price?`),
    "Which shop? What price?",
  );
  assert.equal(
    askInMessage(
      `${long}\n\n${"And the far one ".repeat(20)}too?\n\nWhat price?`,
    ),
    "What price? …",
  );
  assert.equal(askInMessage(`${long}\n\nWhich shop?\n\nBye.`), "Which shop?");
});
