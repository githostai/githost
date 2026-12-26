import assert from "node:assert/strict";
import { test } from "node:test";
import { changedWords } from "../src/lib/changed-words.ts";
import type { PageWords } from "../src/lib/repo/words-changed.ts";
import { inShort, pagesInShort } from "../src/lib/words-in-short.ts";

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

void test("several pages in a line: on how many of them something is gone, and never that nothing is", () => {
  const page = (
    gone: string[],
    fresh: string[],
    also: string[] = [],
  ): PageWords => ({
    is: "compared",
    path: "a.html",
    was: 9,
    words: changedWords(gone, fresh),
    byLine: false,
    also,
  });
  const right = page([], ["Open all winter."]);
  const lost = page(["We keep a deposit."], []);
  const edited = page([OLD], ["Bring the boat back to the pier by five."]);
  const deleted: PageWords = { is: "deleted", path: "b.html" };
  const unread: PageWords = { is: "unread", path: "c.html" };
  for (const [pages, says] of [
    [[right, right], "every sentence still there"],
    [[right, lost, edited], "words gone or changed on 2 of them"],
    [[deleted, lost], "words gone or changed on each of them"],
    [[right, unread], "githost can't compare 1 of them"],
    [
      [right, page([OLD], [], ["d.html", "e.html"])],
      "words gone or changed on 3 of them",
    ],
    [
      [right, lost, unread],
      "words gone or changed on 1 of them, githost can't compare 1 of them",
    ],
  ] as const)
    assert.equal(pagesInShort(pages), says);
});
