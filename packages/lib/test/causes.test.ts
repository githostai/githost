import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NOT_RUNNING,
  NOT_RUNNING_START,
  QUESTION_OPEN,
  waitWords,
} from "../src/causes.ts";

void test("a message behind an open question: the person who may answer hears what it asks, anyone else whom it waits for", () => {
  assert.equal(
    waitWords(QUESTION_OPEN, "permission prompt"),
    "is asking for your permission: it reads this once you've answered",
  );
  assert.equal(
    waitWords(QUESTION_OPEN, "input needed"),
    "has a question open for you: it reads this once you've answered",
  );
  assert.equal(
    waitWords(QUESTION_OPEN, "sign-in"),
    "can't answer until you sign in to Claude on its computer",
  );
  assert.equal(
    waitWords(QUESTION_OPEN),
    "is waiting for its person to answer a question: it reads this after that",
  );
});

void test("a message to an agent whose session is over, from somebody who can't start it: says so, and whom to ask (#1144)", () => {
  assert.equal(
    waitWords(NOT_RUNNING),
    "isn't running, and a message from you doesn't start it: it reads this only once its person, or an agent above it, starts it again. Ask one of them, or do without it",
  );
  assert.equal(
    waitWords(NOT_RUNNING_START),
    "isn't running: it reads this when it's started again",
  );
});
