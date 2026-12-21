// A rendered heading's link to itself (lib/heading-links.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { headingLinks } from "../src/lib/heading-links.ts";
import { nested } from "../src/lib/nest.ts";

void test("a heading links to its own id, and keeps its words as its name", () => {
  const html = headingLinks(
    nested('<h2 id="user-content-a--b">A &amp; <code>b</code></h2><p>x</p>', 2),
  );
  assert.match(
    html,
    /^<h2 aria-level="3" id="user-content-a--b" aria-labelledby="name:user-content-a--b"><span id="name:user-content-a--b">A &amp; <code>b<\/code><\/span><a class="heading-link" href="#user-content-a--b" aria-label="Link to A &amp; b"><svg /,
  );
  assert.ok(html.endsWith("</svg></a></h2><p>x</p>"));
});

void test("a quote in a heading stays inside its link's name", () => {
  assert.match(
    headingLinks('<h3 id="q">Say "hi" onclick="x</h3>'),
    /aria-label="Link to Say &quot;hi&quot; onclick=&quot;x"/,
  );
});

void test("a heading of only a picture has a named link, and no empty name of its own", () => {
  const html = headingLinks('<h1 id="logo"><img src="/x.png"></h1>');
  assert.match(html, /aria-label="Link to this heading"/);
  assert.doesNotMatch(html, /aria-labelledby/);
});

void test("no id, or inside a link already: as written", () => {
  for (const html of [
    "<h2>Plain</h2>",
    '<a href="/x"><h2 id="in">In a link</h2></a>',
    "<p>No headings</p>",
  ])
    assert.equal(headingLinks(html), html);
  assert.match(
    headingLinks('<a href="/x">y</a><h2 id="after">After</h2>'),
    /heading-link/,
  );
});

void test("a heading that is a link keeps it beside its own, never one inside the other", () => {
  assert.match(
    headingLinks('<h2 id="v">[<a href="/r">1.2.0</a>] today</h2>'),
    /<span id="name:v">\[<a href="\/r">1\.2\.0<\/a>\] today<\/span><a class="heading-link" href="#v" aria-label="Link to \[1\.2\.0\] today">/,
  );
});
