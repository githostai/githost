// Which part of what an agent was asked for its row shows (src/lib/people-box/asked-text.ts, githost#1122).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fromTyped } from "../src/lib/people-box/asked-text.ts";

const ASKED =
  "Say on the harbor's front page when the last ferry leaves in winter, and which quay it leaves from";

void test("the word that found it is in sight: from the start where it's there, else from a little before it", () => {
  assert.equal(fromTyped(ASKED, "harb"), ASKED);
  assert.equal(
    fromTyped(ASKED, "QUAY"),
    "…in winter, and which quay it leaves from",
  );
  // The first word that begins so counts, and one that only has it inside doesn't.
  assert.equal(
    fromTyped(ASKED, "leav"),
    "…when the last ferry leaves in winter, and which quay it leaves from",
  );
  assert.equal(fromTyped(ASKED, "uay"), ASKED);
});

void test("nothing typed, another form of the word, or a word longer than what goes before it", () => {
  for (const typed of ["", "-", "ferries"])
    assert.equal(fromTyped(ASKED, typed), ASKED);
  const long = `${"a".repeat(60)} quay`;
  assert.equal(fromTyped(long, "quay"), "…quay");
});

void test("a name's words count one by one, and letters beyond English ones too", () => {
  assert.equal(
    fromTyped(ASKED, "winter-quay"),
    "…last ferry leaves in winter, and which quay it leaves from",
  );
  assert.equal(
    fromTyped(`${"Say it once more. ".repeat(4)}Öffne das Café`, "öff"),
    "…more. Say it once more. Öffne das Café",
  );
});
