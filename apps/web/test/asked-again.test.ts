// What goes along when somebody asks a new agent for what they asked another (lib/account/again-words.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  againAsked,
  againRef,
  againWords,
  START_MAX,
} from "../src/lib/account/again-words.ts";

void test("a link names the request: an agent and when it was asked", () => {
  const ref = againRef("mara/notes-sweep", 1_798_000_000_000);
  assert.deepEqual(againAsked(ref), {
    login: "mara/notes-sweep",
    setAt: 1_798_000_000_000,
  });
  // An account made before new names had a rule may have a dot.
  assert.equal(
    againAsked(againRef("mara/notes.v2", 5))?.login,
    "mara/notes.v2",
  );
  for (const typed of [
    null,
    "",
    "List the late boats",
    "mara/notes-sweep",
    "notes-sweep@5",
    `${ref} and more`,
    `${ref}\nmore`,
  ])
    assert.equal(againAsked(typed), null, String(typed));
});

void test("the brief and what the first agent said go along, as far as the box holds them", () => {
  const asked = {
    sentence: "List the late boats",
    body: "Only this month.",
    said: "Six so far.",
    of: "notes-sweep",
  };
  assert.deepEqual(againWords(asked), {
    words:
      "List the late boats\n\nOnly this month.\n\nnotes-sweep began on this. What it last said about it:\n\nSix so far.",
    briefLeft: false,
  });
  assert.equal(
    againWords({ ...asked, body: "", said: null }).words,
    "List the late boats",
  );
  const long = againWords({
    ...asked,
    body: "x".repeat(START_MAX),
    said: "y".repeat(START_MAX),
  });
  assert.equal(long.briefLeft, true);
  assert.ok(long.words.length < START_MAX);
  assert.ok(long.words.startsWith("List the late boats\n\nnotes-sweep began"));
});
