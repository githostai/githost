import assert from "node:assert/strict";
import { test } from "node:test";
import { QUESTION_OPEN, waitWords } from "../src/causes.ts";

test("a message behind an open question: the person who may answer hears what it asks, anyone else whom it waits for", () => {
  assert.equal(
    waitWords(QUESTION_OPEN, "permission prompt"),
    "is asking whether it may run a command: it reads this once you've answered",
  );
  assert.equal(
    waitWords(QUESTION_OPEN, "input needed"),
    "has a question open for you: it reads this once you've answered",
  );
  assert.equal(
    waitWords(QUESTION_OPEN),
    "is waiting for its person to answer a question: it reads this after that",
  );
});
