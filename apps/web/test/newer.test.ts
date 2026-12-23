// lib/newer.ts: when an open page takes githost's new version, and when an update is none of its business.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  changed,
  filesOf,
  Heard,
  SETTLED_MS,
  stampOf,
  written,
} from "../src/lib/newer.ts";

// The slice of jsdom this test uses (the package ships no types here).
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: { document: Document } };
};
const doc = (html: string): Document => new JSDOM(html).window.document;
const page = (...files: string[]): Document =>
  doc(
    files
      .map((f) =>
        f.endsWith(".css")
          ? `<link rel="stylesheet" href="/_astro/${f}">`
          : `<script type="module" src="/_astro/${f}"></script>`,
      )
      .join(""),
  );
const differ = (a: Document, b: Document): boolean =>
  changed(filesOf(a), filesOf(b));

void test("a page has changed when a file it runs is another one now", () => {
  const mine = page("Layout.CTojR7E3.css", "Follow.astro_lang.D2q-tM_y.js");
  assert.equal(differ(mine, mine), false);
  assert.equal(
    differ(mine, page("Layout.CTojR7E3.css", "Follow.astro_lang.AAAAAAAA.js")),
    true,
  );
  // A part that came or went as its subject changed isn't an update.
  assert.equal(
    differ(mine, page("Layout.CTojR7E3.css", "MergeBox.C8j3VEbl.css")),
    false,
  );
  // Two files of one name, in either order.
  const two = page("index.AAAAAAAA.js", "index.BBBBBBBB.js");
  assert.equal(
    differ(two, page("index.BBBBBBBB.js", "index.AAAAAAAA.js")),
    false,
  );
  assert.equal(
    differ(two, page("index.BBBBBBBB.js", "index.CCCCCCCC.js")),
    true,
  );
});

void test("an island's own script counts", () => {
  const island = (hash: string): Document =>
    doc(
      `<astro-island component-url="/_astro/Shell.${hash}.js" renderer-url="/_astro/client.AAAAAAAA.js"></astro-island>`,
    );
  assert.equal(differ(island("AAAAAAAA"), island("BBBBBBBB")), true);
  assert.equal(differ(island("AAAAAAAA"), island("AAAAAAAA")), false);
});

void test("another version is acted on once it alone has answered for a while", () => {
  const h = new Heard("one");
  h.hear("one", 0);
  assert.equal(h.dueIn(0), undefined);
  h.hear("two", 1000);
  assert.equal(h.dueIn(1000), SETTLED_MS);
  // Heard again, it isn't begun again.
  h.hear("two", 61_000);
  assert.equal(h.dueIn(61_000), SETTLED_MS - 60_000);
  // During an update both answer: the old one again starts it over, and so does a third.
  h.hear("one", 70_000);
  assert.equal(h.dueIn(70_000), undefined);
  h.hear("two", 80_000);
  h.hear("three", 90_000);
  assert.equal(h.version, "three");
  assert.equal(h.dueIn(90_000 + SETTLED_MS), 0);
  // It changed nothing here: from then on it's the page's own.
  h.same();
  h.hear("three", 999_000);
  assert.equal(h.dueIn(999_000), undefined);
});

void test("a page says which version drew it, and one that doesn't is left alone", () => {
  assert.deepEqual(
    stampOf(doc('<meta name="githost-version" content="v1" data-fixes="3">')),
    { version: "v1", fixes: 3 },
  );
  assert.equal(stampOf(doc("<p>Docs</p>")), undefined);
});

void test("what's typed, ticked or chosen is seen", () => {
  const d = doc(
    '<textarea>as it came</textarea><input type="checkbox" checked><input type="hidden" value="x"><select><option selected>a</option><option>b</option></select><select id="none"><option>a</option></select>',
  );
  const at = <T extends Element>(sel: string): T => {
    const el = d.querySelector<T>(sel);
    assert.ok(el !== null, sel);
    return el;
  };
  assert.equal(written(d), false);
  at<HTMLTextAreaElement>("textarea").value = "mine";
  assert.equal(written(d), true);
  at<HTMLTextAreaElement>("textarea").value = "as it came";
  at<HTMLInputElement>("[type=checkbox]").checked = false;
  assert.equal(written(d), true);
  at<HTMLInputElement>("[type=checkbox]").checked = true;
  at<HTMLSelectElement>("select").value = "b";
  assert.equal(written(d), true);
});
