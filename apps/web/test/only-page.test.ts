// Which page is offered at the top of a commit's page: one, and only when it's surely the only one (githost#1114).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pageAfter } from "../src/lib/picture-diff.ts";
import { onlyPage } from "../src/lib/repo/only-page.ts";

const file = (path: string, status = "modified") => ({ path, status });

void test("the one web page is offered, changed or new, whatever else changed", () => {
  const rest = [file("site.css"), file("old.html", "deleted")];
  assert.equal(onlyPage([file("rates.html"), ...rest], true), "rates.html");
  assert.equal(
    onlyPage([file("a/new.htm", "added"), ...rest], true),
    "a/new.htm",
  );
});

void test("several, none, or a list that isn't whole offers none", () => {
  assert.equal(onlyPage([file("a.html"), file("b.html")], true), undefined);
  assert.equal(onlyPage([file("site.css")], true), undefined);
  assert.equal(onlyPage([file("rates.html")], false), undefined);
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
