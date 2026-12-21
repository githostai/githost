// The changelog's Atom feed (lib/changelog-feed.ts): its order, its ids, and text a reader can use.
import assert from "node:assert/strict";
import { test } from "node:test";
import { feedXml } from "../src/lib/changelog-feed.ts";

const entry = (
  id: string,
  date: string,
  order: number,
  added = `${date}T20:00:00Z`,
) => ({
  id,
  title: `Title of ${id}`,
  date,
  order,
  added,
  html: "<p>Text.</p>",
});

void test("newest day first, and within a day by its order", () => {
  const xml = feedXml([
    entry("old", "2026-12-18", 1, "2026-12-21T09:30:00Z"),
    entry("second", "2026-12-20", 2),
    entry("first", "2026-12-20", 1),
  ]);
  const ids = [...xml.matchAll(/<id>tag:githost\.ai,2026:changelog\/(.+?)</g)];
  assert.deepEqual(
    ids.map((m) => m[1]),
    ["first", "second", "old"],
  );
  // The feed changed when an entry last joined it, here on a day that already had some.
  assert.equal(/<updated>(.+?)</.exec(xml)?.[1], "2026-12-21T09:30:00Z");
});

void test("text is escaped once, a title loses its backticks, and links are whole addresses", () => {
  const xml = feedXml([
    {
      ...entry("a", "2026-12-20", 1),
      title: "Use `git push` & <more>",
      html: '<p>See <a href="/docs">the docs</a> &amp; <a href="https://example.com/x">this</a>.</p>',
      docs: { href: "/docs/using/projects#insights", label: "Insights" },
    },
  ]);
  assert.match(xml, /<title>Use git push &amp; &lt;more&gt;<\/title>/);
  assert.match(xml, /&lt;a href=&quot;https:\/\/githost\.ai\/docs&quot;&gt;/);
  assert.match(xml, /docs&lt;\/a&gt; &amp;amp; /);
  assert.match(xml, /href=&quot;https:\/\/example\.com\/x&quot;/);
  assert.match(xml, /https:\/\/githost\.ai\/docs\/using\/projects#insights/);
});

void test("a changelog with nothing in it is refused, not a feed with no date", () => {
  assert.throws(() => feedXml([]), /no entries/);
});
