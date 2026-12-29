// What a copy from GitHub says didn't come (githost#605).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  commitsLeft,
  commitsTake,
  leftInShort,
  missedInTwo,
  missedWords,
  missingLine,
  moreElsewhere,
  readingWords,
  resolvedWords,
  siteLeftThere,
  siteThere,
  unreadYet,
  waitAgainWords,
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

void test("says what closed pull requests' commits take, and which stayed on GitHub, once the copy is past them", () => {
  const commits = { state: "here", came: 606, left: 0, bytes: 48e6 } as const;
  assert.equal(commitsTake(undefined), undefined);
  assert.equal(commitsTake({ ...commits, bytes: 0 }), undefined);
  assert.equal(commitsTake(commits), "Closed pull requests' commits: 48 MB.");
  assert.deepEqual(commitsLeft(undefined), []);
  assert.deepEqual(commitsLeft(commits), []);
  assert.deepEqual(commitsLeft({ ...commits, state: "coming", left: 2 }), []);
  const left = commitsLeft({
    ...commits,
    state: "missing",
    left: 1,
    why: "no-room",
  });
  assert.deepEqual(
    left.map((one) => one.what),
    ["Commits of 1 closed pull request"],
  );
  assert.match(
    left.map((one) => one.why).join(),
    /past 80% of its plan's storage/,
  );
  // In the line at the top, for whoever would delete the project on GitHub.
  assert.equal(
    leftInShort(left),
    "Some of it is only on GitHub: commits of 1 closed pull request.",
  );
});

void test("says which conversations on lines were resolved, or why it isn't known", () => {
  assert.equal(resolvedWords({ pulls: 3 }), undefined);
  assert.match(resolvedWords({ "line-comments": 4 }) ?? "", /didn't find out/);
  assert.equal(resolvedWords({ "line-comments": 4, threads: 0 }), undefined);
  assert.equal(
    resolvedWords({ "line-comments": 4, threads: 1 }),
    "1 conversation on lines of code was resolved on GitHub, and marked so here.",
  );
  assert.equal(
    readingWords({ list: "threads", came: {} }),
    "Finding out which comments on lines were resolved",
  );
  assert.equal(
    unreadYet({ list: "threads", came: {}, stopped: "asked" }).what,
    "Releases and reviews",
  );
});

void test("sets apart what somebody could lose by deleting the project on GitHub", () => {
  const { there, rest } = missedInTwo({
    reactions: 3,
    "release-files": 42,
    "open-pull-requests": 31,
  });
  assert.deepEqual(
    [there, rest].map((words) => words.map((m) => m.what)),
    [
      [
        "31 pull requests still open on GitHub",
        "42 files attached to releases",
      ],
      ["3 reactions"],
    ],
  );
});

void test("the top of the page names what's only on GitHub, and doesn't claim what it couldn't see", () => {
  const thing = (short: string, isUnsure?: true) => ({
    what: "",
    why: "",
    short,
    isUnsure,
  });
  assert.equal(leftInShort([]), undefined);
  assert.equal(leftInShort([{ what: "Rules", why: "" }]), undefined);
  assert.equal(
    leftInShort([thing("214 large files"), thing("its wiki", true)]),
    "Some of it is only on GitHub: 214 large files.",
  );
  assert.equal(
    leftInShort([thing("large files", true)]),
    "Some of it may be only on GitHub: large files.",
  );
  assert.equal(
    leftInShort(["a", "b", "c", "d"].map((short) => thing(short))),
    "Some of it is only on GitHub: a, b, c, and more.",
  );
});

void test("says how far through the reviews it is", () => {
  assert.equal(
    readingWords({ list: "reviews", reviewed: 1200, came: { pulls: 1319 } }),
    "Reading reviews: 1,200 of 1,319 pull requests done",
  );
  assert.equal(
    readingWords({ list: "comments", reviewed: 0, came: {} }),
    "Reading comments",
  );
});

void test("a copy that waits for GitHub's limit says it may wait again, and for how much", () => {
  assert.equal(
    waitAgainWords({ list: "reviews", reviewed: 36, came: { pulls: 336 } }),
    ", and may have to wait again: the reviews of 300 of 336 pull requests are still to come",
  );
  assert.equal(
    waitAgainWords({ list: "reviews", reviewed: 6, came: { pulls: 6 } }),
    "",
  );
  assert.equal(
    waitAgainWords({ list: "comments", came: {} }),
    ", and may have to wait again",
  );
});

void test("says how many more are open on GitHub than it names", () => {
  const elsewhere = [{ number: 4, title: "A" }];
  assert.equal(
    moreElsewhere({ missed: { "open-pull-requests": 3 }, elsewhere }),
    2,
  );
  assert.equal(moreElsewhere({ missed: {}, elsewhere: [] }), 0);
  // From an object that doesn't copy pull requests yet.
  assert.equal(moreElsewhere({ missed: { "pull-requests": 3 } }), 0);
});

void test("says what a stopped copy hadn't read yet", () => {
  const stopped = "asked";
  assert.equal(
    unreadYet({ list: "comments", came: { comments: 94 }, stopped }).what,
    "The rest of the comments, comments on lines of code, releases, and reviews",
  );
  assert.equal(
    unreadYet({ list: "issues", came: { labels: 2 }, stopped }).what,
    "Issues, comments, comments on lines of code, releases, and reviews",
  );
  assert.match(
    unreadYet({ list: "issues", came: {}, stopped: "too-large" }).why,
    /can't go on/,
  );
});

void test("what puts the website online there, and when it may refuse what's made here", () => {
  const now = Date.UTC(2026, 11, 26);
  const at = Date.UTC(2026, 11, 20);
  const of = (host: "vercel" | "github-pages", closed?: boolean) =>
    siteThere({ site: { host, at, private: closed } }, now);
  assert.deepEqual(of("vercel", false), {
    host: "Vercel",
    at,
    mayRefuse: false,
    mirrored: undefined,
  });
  assert.equal(of("vercel", true)?.mayRefuse, true);
  // Not known to be public: the careful words.
  assert.equal(of("vercel")?.mayRefuse, true);
  assert.deepEqual(of("github-pages", true), {
    host: "GitHub Pages",
    at,
    mayRefuse: false,
    mirrored: undefined,
  });
  // Nothing for over a year: it may be somewhere else by now.
  assert.equal(
    siteThere({ site: { host: "vercel", at: Date.UTC(2025, 10, 1) } }, now),
    undefined,
  );
  // A small site may stay as it is for years, and still be up.
  assert.equal(
    siteThere({ site: { host: "github-pages", at: Date.UTC(2022, 1, 1) } }, now)
      ?.host,
    "GitHub Pages",
  );
  assert.equal(siteThere({}, now), undefined);
});

void test("a change merged here says the website is put online from GitHub, until that's sorted out", () => {
  const now = Date.UTC(2026, 11, 26);
  const day = 24 * 60 * 60_000;
  const copied = {
    startedAt: now - 2 * day,
    site: {
      host: "vercel",
      at: now - 3 * day,
      private: false,
      mirrored: false,
    },
  } as const;
  const change = { mergedAt: now - day, wentOut: false, siteHere: false };
  assert.equal(siteLeftThere(copied, change, now)?.host, "Vercel");
  const quiet = [
    [undefined, change],
    // Passed on already, or the reader may not know whether it is.
    [{ ...copied, site: { ...copied.site, mirrored: true } }, change],
    [{ ...copied, site: { ...copied.site, mirrored: undefined } }, change],
    // Merged on GitHub, before it came here.
    [copied, { ...change, mergedAt: now - 5 * day }],
    // Something here puts it online, or githost can't tell.
    [copied, { ...change, wentOut: true }],
    [copied, { ...change, siteHere: true }],
    [copied, { ...change, siteHere: undefined }],
  ] as const;
  for (const [c, m] of quiet) assert.equal(siteLeftThere(c, m, now), undefined);
});
