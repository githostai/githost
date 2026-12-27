// Which pages are offered at the top of a commit's page, and where each is opened (githost#1114).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pageAfter } from "../src/lib/picture-diff.ts";
import { pagesLeft } from "../src/lib/repo/pages-left.ts";

const file = (path: string, status = "modified") => ({ path, status });

void test("a web page that's changed or new is offered, and one that's deleted or another file isn't", () => {
  const files = [
    file("site.css"),
    file("old.html", "deleted"),
    file("a/new.htm", "added"),
    file("rates.html"),
  ];
  assert.deepEqual(pagesLeft(files, undefined), ["a/new.htm", "rates.html"]);
  assert.deepEqual(pagesLeft([file("site.css")], "unread"), []);
});

void test("those likeliest to have lost something come first, and the rest keep their order", () => {
  const words = {
    pages: [
      { is: "unread", path: "rates.html" },
      { is: "unread", path: "notes.txt" },
      { is: "unread", path: "hut.html" },
    ],
    numbers: [],
    more: 0,
    others: [],
    besides: [],
    listed: true,
    from: "old",
  } as const;
  assert.deepEqual(
    pagesLeft(
      ["a.html", "b.html", "hut.html", "rates.html"].map((p) => file(p)),
      words,
    ),
    ["rates.html", "hut.html", "a.html", "b.html"],
  );
});

void test("a page is opened at the commit it's read from, a fork's through its pull request, and other files aren't pages", () => {
  const at = { repo: "harbor/host", oid: "abc" };
  assert.match(
    pageAfter(at, "hire/rates.html") ?? "",
    /^\/harbor\/host\/blob\?.*abc/,
  );
  assert.match(
    pageAfter({ ...at, pull: 3 }, "rates.html") ?? "",
    /^\/harbor\/host\/open\?.*pull=3/,
  );
  assert.equal(pageAfter(at, "rates.md"), undefined);
});
