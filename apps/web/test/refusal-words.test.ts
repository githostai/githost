// A branch rule's refusal, as a page says it (lib/rule-words.ts refusedByRule, which collab-forms' failure uses).
import assert from "node:assert/strict";
import { test } from "node:test";
import { refusedByRule } from "../src/lib/rule-words.ts";

void test("a branch rule's refusal reads as sentences, with what to do", () => {
  assert.equal(
    refusedByRule(
      "protected: new branches named frozen/* aren't allowed here (use another name, or ask an administrator)",
    ),
    "A branch rule stops it: new branches named frozen/* aren't allowed here. Use another name, or ask an administrator.",
  );
  assert.equal(
    refusedByRule("protected: force pushes are not allowed"),
    "A branch rule stops it: force pushes are not allowed.",
  );
});

void test("another refusal is left to say itself", () => {
  assert.equal(refusedByRule("only an administrator can"), undefined);
});
