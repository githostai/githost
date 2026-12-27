import assert from "node:assert/strict";
import { test } from "node:test";
import { changedWords } from "../src/lib/changed-words.ts";
import type { PageWords } from "../src/lib/repo/words-changed.ts";
import {
  inShort,
  pagesInShort,
  wordsAtTop,
} from "../src/lib/words-in-short.ts";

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

const compared = (
  gone: string[],
  fresh: string[] = [],
  { also = [], byLine = false }: { also?: string[]; byLine?: boolean } = {},
) =>
  ({
    is: "compared",
    path: "rates.html",
    was: 9,
    byLine,
    also,
    words: changedWords(gone, fresh),
  }) as const;
const RATES = { path: "rates.html", status: "modified" };
const top = (
  pages: PageWords[],
  { files = [RATES], whole = true, more = 0 } = {},
) => wordsAtTop({ pages, numbers: [], more, others: [] }, { files, whole });

void test("at the top, what's gone comes first: the sentence where it's one, else how many", () => {
  assert.deepEqual(top([compared([OLD], [], { also: ["hut.html"] })]), {
    says: "1 sentence is gone",
    gone: OLD,
    uncompared: [],
  });
  assert.equal(
    top([compared([OLD]), compared([OLD, "We keep a deposit."])])?.says,
    "2 sentences are gone",
  );
  assert.equal(
    top([compared(["a,1"], [], { byLine: true })])?.says,
    "1 line is gone",
  );
  const deleted = { is: "deleted", path: "old.html" } as const;
  assert.equal(top([deleted])?.says, "1 whole file is gone");
  assert.equal(
    top([deleted, compared([OLD])])?.says,
    "1 sentence and 1 whole file are gone",
  );
  // Known to be gone, it's said whatever else wasn't compared.
  assert.equal(
    top([compared([OLD])], { whole: false })?.says,
    "1 sentence is gone",
  );
});

void test("a rule turned round by one word is said, with that word", () => {
  const turned = compared(
    ["Children under 12 need an adult on board."],
    ["Children under 12 need no adult on board."],
  );
  const said = top([turned]);
  assert.equal(said?.says, "No sentence is gone, and 1 was changed");
  assert.deepEqual(
    said.changed?.filter((r) => r.is !== "same").map((r) => r.text.trim()),
    ["an", "no"],
  );
  // Some of the work wasn't compared, so nothing says that none is gone.
  assert.equal(top([turned], { whole: false })?.says, "1 sentence was changed");
  assert.equal(
    top([turned, compared(["We keep a deposit."])])?.says,
    "1 sentence is gone, and 1 was changed",
  );
});

void test("that nothing is gone is said only where all of it was compared, and what wasn't is named", () => {
  const added = compared([], ["We open at 9 and close at 6."]);
  assert.deepEqual(top([added]), {
    says: "Every sentence that was in the file is still in it, word for word, and 1 is new",
    uncompared: [],
  });
  assert.equal(
    top([compared([], [], { also: ["hut.html"] })])?.says,
    "Every sentence that was in the files is still there, word for word, and none is new",
  );
  // A script or a style may hold words, or hide them. A new file took nothing away.
  assert.deepEqual(
    top([added], {
      files: [
        RATES,
        { path: "site/build.js", status: "modified" },
        { path: "site/new.css", status: "added" },
      ],
    })?.uncompared,
    ["site/build.js"],
  );
  const unread = { is: "unread", path: "long.html" } as const;
  assert.equal(top([added], { whole: false }), undefined);
  assert.equal(top([added], { more: 1 }), undefined);
  assert.equal(top([added, unread]), undefined);
  // The same words with other capitals aren't there word for word.
  assert.equal(
    top([compared(["We keep a deposit."], ["We keep a Deposit!"])]),
    undefined,
  );
  const work = { files: [RATES], whole: true };
  assert.equal(wordsAtTop("unread", work), undefined);
  assert.equal(wordsAtTop(undefined, work), undefined);
});
