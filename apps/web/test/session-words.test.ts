// What a session's title says it was for (lib/session-words.ts sessionWords, githost#630).
import assert from "node:assert/strict";
import { test } from "node:test";
import { withBrief } from "@githost/lib/start-words";
import { sessionWords } from "../src/lib/session-words.ts";

void test("its goal, else the first line it was started with, else whose conversation it was", () => {
  const goal = { repo: "acceptance/atlas", number: 3 };
  assert.deepEqual(sessionWords({ goal, message: "Read it." }, "scribe"), {
    words: "atlas#3",
    said: false,
  });
  assert.deepEqual(
    sessionWords(
      { goal: null, message: "\n  Say hello, then wait.\nMore." },
      "scribe",
    ),
    { words: "Say hello, then wait.", said: true },
  );
  // Told its goal's brief too, which comes first: what was said with this start.
  assert.deepEqual(
    sessionWords(
      { goal: null, message: withBrief("Carry on.", "Cut the rows.") },
      "scribe",
    ),
    { words: "Carry on.", said: true },
  );
  // None, or not the reader's to see: never that it has no goal, since its agent may have one.
  for (const message of [null, "", " \n "])
    assert.deepEqual(sessionWords({ goal: null, message }, "scribe"), {
      words: "A conversation with scribe",
      said: false,
    });
  const long = sessionWords(
    { goal: null, message: "word ".repeat(60) },
    "scribe",
  ).words;
  assert.ok(long.length <= 120 && long.endsWith("word…"), long);
});
