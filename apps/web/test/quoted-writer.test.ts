// Whose words a notification quotes, and so whom its line names (src/lib/inbox/writer.ts, githost/githost#157).
import assert from "node:assert/strict";
import { test } from "node:test";
import { quotedOf } from "../src/lib/inbox/writer.ts";

const said = (author: string | null, quote: string, mentions_you: boolean) => ({
  author,
  quote,
  mentions_you,
});

void test("the words that mention the reader go with whoever wrote them, not with whoever wrote there last (githost#157)", () => {
  const got = quotedOf(
    [
      said("mara/schema-follow", "@mara which name should it have?", true),
      said("mara/floor-queue", "Rebased on main.", false),
    ],
    [],
    undefined,
  );
  assert.equal(got.words, "@mara which name should it have?");
  assert.deepEqual(got.writer, {
    login: "mara/schema-follow",
    type: "Bot",
    owner: "mara",
  });
});

void test("where somebody can't go on without an answer, theirs are the words quoted, read or not", () => {
  assert.equal(
    quotedOf(
      [said("mara/a", "@mara fyi", true), said("mara/b", "@mara may I?", true)],
      [],
      "mara/b",
    ).words,
    "@mara may I?",
  );
  const by = (login: string) =>
    ({ login, type: "Bot", owner: "mara" }) as const;
  const read = [
    { words: "@mara fyi", writer: by("mara/a") },
    { words: "@mara may I?", writer: by("mara/b") },
  ];
  assert.equal(quotedOf([], read, "mara/b").words, "@mara may I?");
  assert.equal(quotedOf([], read, undefined).writer?.login, "mara/a");
});

void test("a person is a person, and words nobody's name was found for have none", () => {
  assert.deepEqual(
    quotedOf([said("rhea", "Thanks", false)], [], undefined).writer,
    { login: "rhea", type: "User" },
  );
  assert.equal(
    quotedOf([said(null, "Hi", true)], [], undefined).writer,
    undefined,
  );
});
