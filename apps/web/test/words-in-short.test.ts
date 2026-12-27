import assert from "node:assert/strict";
import { test } from "node:test";
import { changedWords } from "../src/lib/changed-words.ts";
import type { PageWords, WordsChanged } from "../src/lib/repo/words-changed.ts";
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
    still: [],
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
  {
    also = [],
    byLine = false,
    still = [],
  }: { also?: string[]; byLine?: boolean; still?: string[] } = {},
) =>
  ({
    is: "compared",
    path: "rates.html",
    was: 9,
    byLine,
    also,
    still,
    words: changedWords(gone, fresh),
  }) as const;
const file = (
  path: string,
  status: "added" | "deleted" | "modified" | "renamed",
  oldPath: string | null = null,
  lines = 1,
) => ({
  path,
  oldPath,
  status,
  additions: lines,
  deletions: lines,
  binary: false,
});
const RATES = file("rates.html", "modified");
const TURNED = compared(
  ["Children under 12 need an adult on board."],
  ["Children under 12 need no adult on board."],
);
const top = (
  pages: PageWords[],
  {
    files = [RATES],
    whole = true,
    ...read
  }: Partial<WordsChanged> & {
    files?: (typeof RATES)[];
    whole?: boolean;
  } = {},
) =>
  wordsAtTop(
    {
      pages,
      numbers: [],
      more: 0,
      others: [],
      besides: [],
      ...read,
    },
    { files, whole },
  );
const NOTHING_MORE = {
  besides: false,
  deleted: [],
  renamed: [],
  uncompared: [],
};

void test("at the top, what's gone comes first: the sentence where it's one, else how many", () => {
  assert.deepEqual(top([compared([OLD], [], { also: ["hut.html"] })]), {
    says: "1 sentence is gone",
    gone: OLD,
    ...NOTHING_MORE,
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
  assert.equal(
    top([deleted, TURNED])?.says,
    "1 whole file is gone, and 1 sentence was changed",
  );
  // Known to be gone, it's said whatever else wasn't compared.
  assert.equal(
    top([compared([OLD])], { whole: false })?.says,
    "1 sentence is gone",
  );
});

void test("a sentence gone from one place and still in another is said to be in fewer", () => {
  const one = compared([OLD], [], { still: [OLD] });
  assert.deepEqual(top([one]), {
    says: "1 sentence is in fewer places than before",
    gone: OLD,
    ...NOTHING_MORE,
  });
  assert.deepEqual(
    top([one, compared(["We keep a deposit."]), TURNED])?.says,
    "1 sentence is gone, 1 is in fewer places than before, and 1 was changed",
  );
});

void test("what was changed comes before that nothing is gone, which is said only where all was compared", () => {
  const said = top([TURNED]);
  assert.equal(said?.says, "1 sentence was changed");
  assert.equal(said.none, "No sentence is gone");
  assert.deepEqual(
    said.changed?.filter((r) => r.is !== "same").map((r) => r.text.trim()),
    ["an", "no"],
  );
  for (const less of [{ whole: false }, { more: 1 }]) {
    const part = top([TURNED], less);
    assert.equal(part?.says, "1 sentence was changed");
    assert.equal(part.none, undefined);
  }
  assert.equal(
    top([TURNED, compared(["We keep a deposit."])])?.says,
    "1 sentence is gone, and 1 was changed",
  );
  // Prices that changed on many pages are a list of their own under it.
  const numbers = [{ pages: 5, sentences: [], fresh: [] }];
  assert.equal(top([], { numbers })?.says, "Numbers were changed on 5 pages");
  assert.equal(
    top([TURNED], { numbers })?.says,
    "1 sentence was changed, and numbers were changed on 5 pages",
  );
});

void test("that every sentence is there is said only where all of it was compared, with what wasn't", () => {
  const added = compared([], ["We open at 9 and close at 6."]);
  assert.deepEqual(top([added]), {
    says: "Every sentence that was in the file is still in it, word for word, and 1 is new",
    ...NOTHING_MORE,
  });
  assert.equal(
    top([compared([], [], { also: ["hut.html"] })])?.says,
    "Every sentence that was in the files is still there, word for word, and none is new",
  );
  // A script or a style may hold words, or hide them. A new file took nothing away, and a deleted one is gone.
  const beside = top([added], {
    files: [
      RATES,
      file("site/build.js", "modified"),
      file("site/new.css", "added"),
      file("waiver.pdf", "deleted"),
      file("house-rules.html", "renamed", "rules.html", 0),
      file("look.css", "renamed", "old.css", 0),
      file("till.js", "renamed", "pay.js"),
    ],
    besides: ["rates.html"],
  });
  assert.deepEqual(beside?.uncompared, ["site/build.js", "till.js"]);
  assert.deepEqual(beside.renamed, ["rules.html", "old.css", "pay.js"]);
  assert.deepEqual(beside.deleted, ["waiver.pdf"]);
  assert.equal(beside.besides, true);
  const unread = { is: "unread", path: "long.html" } as const;
  assert.equal(top([added], { whole: false }), undefined);
  assert.equal(top([added], { more: 1 }), undefined);
  assert.equal(top([added, unread]), undefined);
  // The same words with other capitals aren't there word for word.
  const alike = top([compared(["We keep a deposit."], ["We keep a Deposit!"])]);
  assert.equal(
    alike?.says,
    "1 sentence differs only in punctuation or capitals",
  );
  assert.equal(alike.none, "No sentence is gone");
  const work = { files: [RATES], whole: true };
  assert.equal(wordsAtTop("unread", work), undefined);
  assert.equal(wordsAtTop(undefined, work), undefined);
});
