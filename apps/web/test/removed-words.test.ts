import assert from "node:assert/strict";
import { test } from "node:test";
import { goneWords, removedWords } from "../src/lib/account/removed-words.ts";

const WAYS = ["owner", "self", "token", "adder", "org"] as const;

void test("a computer that's gone is named, with what ended it (githost#1156)", () => {
  assert.equal(
    goneWords({ name: "laptop", by: "token" }),
    "githost removed laptop, because the token it was added with ended.",
  );
  assert.equal(
    goneWords({ name: "laptop", by: "owner" }),
    "You removed laptop from githost.",
  );
  const said = WAYS.map((by) => goneWords({ name: "laptop", by }));
  assert.equal(new Set(said).size, WAYS.length);
  for (const words of said) assert.match(words, /laptop/);
});

void test("the list of computers says who removed one: you, or an organization's owner", () => {
  assert.equal(removedWords("owner", "you"), "Removed by you");
  assert.equal(
    removedWords("owner", "harbor"),
    "Removed by an owner of harbor",
  );
  assert.equal(
    new Set(WAYS.map((by) => removedWords(by, "you"))).size,
    WAYS.length,
  );
});
