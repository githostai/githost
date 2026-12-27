// What an agent gave as showing it's done, as its page and Home name it (githost/githost#157).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  lastCommit,
  shownRefs,
  showsDone,
} from "../src/lib/account/shows-done.ts";
import type { RefsNow } from "../src/lib/status-refs.ts";

const HERE = "https://githost.example";
const given = (...refs: string[]) =>
  refs.map((ref) => ({ kind: "comment" as const, ref }));
const links: RefsNow = new Map([
  [
    "sam/bakery#1",
    {
      repo: "sam/bakery",
      title: "A page with this week's breads",
      isPull: false,
      state: "open",
    },
  ],
  [
    "sam/site#9",
    {
      repo: "sam/site",
      title: "Photos of each loaf",
      isPull: true,
      state: "open",
    },
  ],
  ["mona/secret#2", null],
]);

void test("an issue, a pull request and a comment there go by the issue's title, and lead to it", () => {
  const all = given(
    `${HERE}/sam/bakery/issues/1#issuecomment-77`,
    "sam/bakery#1",
    "sam/site#4",
  );
  assert.deepEqual(shownRefs(all), [
    { repo: "sam/bakery", number: 1 },
    { repo: "sam/bakery", number: 1 },
    { repo: "sam/site", number: 4 },
  ]);
  assert.deepEqual(showsDone(all, links, HERE), [
    {
      before: "its comment on",
      name: "A page with this week's breads",
      href: "/sam/bakery/issues/1#issuecomment-77",
      after: null,
    },
    {
      before: null,
      name: "A page with this week's breads",
      href: "/sam/bakery/issues/1",
      after: null,
    },
    // Not looked up: by its own name.
    {
      before: null,
      name: "sam/site#4",
      href: "/sam/site/issues/4",
      after: null,
    },
  ]);
});

void test("a pull request says whether it's merged: the work may still be only on a branch", () => {
  assert.deepEqual(showsDone(given("sam/site#9"), links, HERE), [
    {
      before: "pull request",
      name: "Photos of each loaf",
      href: "/sam/site/pull/9",
      after: "not merged yet",
    },
  ]);
});

void test("a commit is what it changed, and one of several goes by its short hash, and leads to its page (githost#1090)", () => {
  const whole = "6e998f1a0b2c3d4e5f60718293a4b5c6d7e8f901";
  const it = {
    before: "commit",
    name: "6e998f1a in sam/bakery",
    href: `/sam/bakery/commit/${whole}`,
    after: null,
  };
  const all = given(
    `sam/bakery@${whole}`,
    `${HERE}/sam/bakery/commit/${whole}`,
    "sam/bakery@6E998F1",
    // Another site's page, and what's no commit.
    `https://elsewhere.example/sam/bakery/commit/${whole}`,
    "sam/bakery@main",
    // One comment there isn't the commit.
    `${HERE}/sam/bakery/commit/${whole}#comment-1`,
  );
  assert.deepEqual(shownRefs(all), [], "it has no title to look up");
  // By itself, it's said in words anybody knows (githost#1114).
  assert.deepEqual(showsDone(given(`sam/bakery@${whole}`), links, HERE), [
    { ...it, before: null, name: "what it changed in sam/bakery" },
  ]);
  assert.deepEqual(showsDone(all, links, HERE), [
    it,
    it,
    {
      ...it,
      name: "6e998f1 in sam/bakery",
      href: "/sam/bakery/commit/6e998f1",
    },
    {
      before: null,
      name: `elsewhere.example/sam/bakery/commit/${whole}`,
      href: `https://elsewhere.example/sam/bakery/commit/${whole}`,
      after: null,
    },
    { before: null, name: "sam/bakery@main", href: null, after: null },
    {
      before: null,
      name: `sam/bakery/commit/${whole}`,
      href: `${HERE}/sam/bakery/commit/${whole}#comment-1`,
      after: null,
    },
  ]);
});

void test("one its reader can't see isn't named to them", () => {
  assert.deepEqual(
    showsDone(
      given("mona/secret#2", `${HERE}/mona/secret/pull/2`),
      links,
      HERE,
    ),
    [],
  );
});

void test("any other address goes by itself, and only https or this githost's own is a link", () => {
  assert.deepEqual(
    showsDone(
      given(
        "https://www.sams-bakery.example/this-week/",
        `${HERE}/sam/bakery/run/main/breads.html`,
        "http://sams-bakery.example/",
        "javascript:alert(1)",
        "42 tests pass",
        // Another githost's issue is that site's page, never one here.
        "https://elsewhere.example/sam/bakery/issues/1",
      ),
      links,
      HERE,
    ),
    [
      {
        before: null,
        name: "sams-bakery.example/this-week",
        href: "https://www.sams-bakery.example/this-week/",
        after: null,
      },
      {
        before: null,
        name: "sam/bakery/run/main/breads.html",
        href: `${HERE}/sam/bakery/run/main/breads.html`,
        after: null,
      },
      {
        before: null,
        name: "http://sams-bakery.example/",
        href: null,
        after: null,
      },
      { before: null, name: "javascript:alert(1)", href: null, after: null },
      { before: null, name: "42 tests pass", href: null, after: null },
      {
        before: null,
        name: "elsewhere.example/sam/bakery/issues/1",
        href: "https://elsewhere.example/sam/bakery/issues/1",
        after: null,
      },
    ],
  );
});

void test("the last commit named speaks for the job, and none does where they're in two repositories", () => {
  const at = (repo: string, oid: string) => ({
    ref: `https://githost.example/${repo}/commit/${oid.repeat(40)}`,
  });
  const last = (...shown: { ref: string }[]) =>
    lastCommit(shown, "https://githost.example")?.oid[0];
  assert.equal(last(at("a/site", "1"), at("a/site", "2")), "2");
  assert.equal(last(at("a/site", "1"), at("a/till", "2")), undefined);
  assert.equal(last(), undefined);
});
