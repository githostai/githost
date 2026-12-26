import assert from "node:assert/strict";
import { test } from "node:test";
import { changedWords } from "../src/lib/changed-words.ts";
import { inShort } from "../src/lib/words-in-short.ts";

const short = (gone: string[], fresh: string[], byLine = false): string =>
  inShort(changedWords(gone, fresh), byLine);
const OLD = "Bring the boat back to the pier by six.";

void test("a page's changes in a line: gone, changed and new, each counted apart", () => {
  assert.equal(
    short(
      ["We keep a deposit.", OLD],
      ["Bring the boat back to the pier by five.", "Open all winter."],
    ),
    "1 sentence gone, 1 changed, 1 new",
  );
  assert.equal(
    short([OLD], ["Bring the boat back to the pier by five."]),
    "1 sentence changed, none new",
  );
  assert.equal(short(["We keep a deposit."], []), "1 sentence gone, none new");
  assert.equal(short(["a,1", "b,2"], [], true), "2 lines gone, none new");
});

void test("nothing gone or changed is said, and what differs only in punctuation is counted", () => {
  assert.equal(
    short([], ["Open all winter."]),
    "every sentence still there, 1 new",
  );
  assert.equal(
    short([OLD], ["Bring the boat back to the pier, by six."]),
    "every sentence still there, none new. 1 more differs only in punctuation or capitals",
  );
});
