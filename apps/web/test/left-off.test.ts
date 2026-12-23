// What a conversation says is new since its reader left off (lib/left-off.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { lineBefore, linesWords, newsWords } from "../src/lib/left-off.ts";

void test("what's new is counted in words, comments first", () => {
  assert.equal(newsWords({ comments: 0, reviews: 0 }), undefined);
  assert.equal(newsWords({ comments: 1, reviews: 0 }), "1 new comment");
  assert.equal(newsWords({ comments: 0, reviews: 2 }), "2 new reviews");
  assert.equal(
    newsWords({ comments: 14, reviews: 1 }),
    "14 new comments and 1 review",
  );
  assert.equal(newsWords({ comments: 500, reviews: 0 }), "500+ new comments");
  assert.equal(linesWords({ lines: 0 }), undefined);
  assert.equal(linesWords({ lines: 1 }), "1 new comment on a line");
  assert.equal(linesWords({ lines: 3 }), "3 new comments on lines");
});

void test("the line goes above the first new entry, and nowhere when that entry is folded away", () => {
  const it = (at: number) => ({ it: { at } });
  const more = { more: {} };
  assert.equal(lineBefore([it(1), it(2), it(5)], 5), 2);
  // The slice was read from the first new one.
  assert.equal(lineBefore([it(1), more, it(5), it(6)], 5), 2);
  // What happened between isn't a comment, and the line may stand above it only when it's drawn.
  assert.equal(lineBefore([it(1), it(6)], 5), 1);
  // An earlier slice was asked for: the first new one is in what's folded.
  assert.equal(lineBefore([it(1), it(2), more, it(9)], 5), undefined);
  assert.equal(lineBefore([it(1)], 5), undefined);
});
