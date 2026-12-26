// A link in an open pull request's description to a file it changes opens the file with its changes (githost#1097).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Changing, linksToChanges } from "../src/lib/links-to-changes.ts";

const PULL: Changing = {
  repo: "harbor/host",
  number: 12,
  origin: "https://githost.test",
  base: "main",
  toDefault: true,
  paths: ["index.html", "docs/a & b.md", "till/prices.csv"],
  forkHead: undefined,
};
const link = (href: string): string =>
  `<p>You can now see it on <a href="${href}" rel="nofollow ugc noopener">the front page</a>.</p>`;
const led = (href: string, pull: Partial<Changing> = {}): string =>
  /href="([^"]*)"/.exec(
    linksToChanges(link(href), { ...PULL, ...pull }),
  )?.[1] ?? "";
const HEAD = "refs%2Fpull%2F12%2Fhead";

void test("every address of a changed file on its base opens it with the changes", () => {
  const to = `/harbor/host/blob?ref=${HEAD}&amp;path=index.html`;
  for (const href of [
    "https://githost.test/harbor/host/blob/main/index.html",
    "/harbor/host/blob/main/index.html",
    "/Harbor/Host/blob/refs/heads/main/index.html",
    "/harbor/host/blob/HEAD/index.html",
    "/harbor/host/blob?path=index.html",
    "/harbor/host/blob?ref=main&amp;path=index.html",
    "/harbor/host/blob?ref=refs%2Fheads%2Fmain&amp;path=index.html",
  ])
    assert.equal(led(href), to, href);
  assert.equal(
    led("/harbor/host/open?path=index.html"),
    `/harbor/host/open?ref=${HEAD}&amp;path=index.html`,
  );
});

void test("a path is matched as its file is named, and the rest of the address is kept", () => {
  assert.equal(
    led("/harbor/host/blob/main/docs/a%20%26%20b.md?plain=1#L10-L20"),
    `/harbor/host/blob?ref=${HEAD}&amp;path=docs%2Fa+%26+b.md&amp;plain=1#L10-L20`,
  );
});

void test("any other link stays as it was written", () => {
  for (const href of [
    "https://elsewhere.test/harbor/host/blob/main/index.html",
    "/harbor/other/blob/main/index.html",
    "/harbor/host/blob/main/about.html",
    "/harbor/host/blob/v1/index.html",
    "/harbor/host/blob?ref=agents%2Fhours&amp;path=index.html",
    "/harbor/host/tree/main",
    "/harbor/host/blob/main/%zz",
    "#hours",
    "mailto:mara@harbor.test",
  ])
    assert.equal(led(href), href, href);
});

void test("a link that names no branch means the default one, not another base", () => {
  const release = { base: "release/2", toDefault: false };
  assert.equal(
    led("/harbor/host/blob?path=index.html", release),
    "/harbor/host/blob?path=index.html",
  );
  assert.equal(
    led("/harbor/host/blob/release/2/index.html", release),
    `/harbor/host/blob?ref=${HEAD}&amp;path=index.html`,
  );
});

void test("from a fork, a web page opens at the fork's commit, and another file on Files changed", () => {
  const fork = { forkHead: "a".repeat(40) };
  assert.equal(
    led("/harbor/host/blob/main/index.html", fork),
    `/harbor/host/open?ref=${"a".repeat(40)}&amp;path=index.html&amp;pull=12`,
  );
  assert.equal(
    led("/harbor/host/blob/main/till/prices.csv", fork),
    "/harbor/host/pull/12/files",
  );
});
