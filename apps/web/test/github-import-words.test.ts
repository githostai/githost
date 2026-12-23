// What a copy from GitHub says didn't come (githost#605).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  missedWords,
  missingLine,
  unreadYet,
} from "../src/lib/repo/github-import-words.ts";

void test("names the most telling thing that didn't come, and that there's more", () => {
  assert.equal(missingLine({}), undefined);
  assert.equal(missingLine({ reactions: 0 }), undefined);
  assert.equal(missingLine({ reactions: 1 }), "1 reaction didn't come.");
  assert.equal(
    missingLine({ reactions: 54, "pull-requests": 1319 }),
    "1,319 pull requests and more didn't come.",
  );
});

void test("lists what didn't come, whole things first", () => {
  assert.deepEqual(
    missedWords({ assignees: 1, "pull-requests": 7 }).map((m) => m.what),
    ["7 pull requests", "1 assignment"],
  );
});

void test("says what a stopped copy hadn't read yet", () => {
  const stopped = "asked";
  assert.equal(
    unreadYet({ list: "comments", came: { comments: 94 }, stopped }).what,
    "The rest of the comments",
  );
  assert.equal(
    unreadYet({ list: "issues", came: { labels: 2 }, stopped }).what,
    "Issues and comments",
  );
  assert.match(
    unreadYet({ list: "issues", came: {}, stopped: "too-large" }).why,
    /can't go on/,
  );
});
