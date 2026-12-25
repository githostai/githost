// The files beside a page that runs (lib/page-files.ts): which its source names, and how much is read.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  BYTES_MAX,
  FILES_MAX,
  pathNamed,
  reader,
  savedPage,
  setIn,
  styleWith,
  urlsIn,
  writing,
} from "../src/lib/page-files.ts";

// The slice of jsdom this test uses (the package ships no types here).
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: { DOMParser: typeof DOMParser } };
};

void test("pathNamed: a file of the repository, counted from the one that names it, and nothing outside", () => {
  const from = "site/look/site.css";
  for (const [written, path] of [
    ["boat.png", "site/look/boat.png"],
    ["../pictures/boat.png?v=2#top", "site/pictures/boat.png"],
    ["./a%20boat.png", "site/look/a boat.png"],
    ["/boat.png", "boat.png"],
    ["../../boat.png", "boat.png"],
  ] as const)
    assert.equal(pathNamed(written, from), path);
  for (const written of [
    "",
    "#top",
    "?v=2",
    "../../../boat.png",
    "/../boat.png",
    "%2e%2e/%2e%2e/%2e%2e/boat.png",
    "https://example.com/boat.png",
    "//example.com/boat.png",
    "\\\\example.com\\boat.png",
    "..\\boat.png",
    "data:image/png;base64,AAAA",
    "javascript:alert(1)",
    "pictures/",
    "%ff",
  ])
    assert.equal(pathNamed(written, from), undefined, written);
});

void test("what a stylesheet and a srcset name, as written", () => {
  assert.deepEqual(
    urlsIn(
      `/* url(old.png) */ a { background: url( "a b.png" ), url('c.png') } @font-face { src: url(d.woff2) format("woff2"), url(d.woff2) }`,
    ),
    ["a b.png", "c.png", "d.woff2"],
  );
  assert.deepEqual(setIn("a.webp 400w, b.webp 800w"), ["a.webp", "b.webp"]);
  assert.deepEqual(setIn("a,1.webp, b.webp 1.5x"), ["a,1.webp", "b.webp"]);
  assert.deepEqual(setIn(" a.webp 1x,b.webp  2x , c.webp"), [
    "a.webp",
    "b.webp",
    "c.webp",
  ]);
});

const bytes = (text: string) => new TextEncoder().encode(text);

void test("each file is read once, and no more than a page's share of all of them", async () => {
  const asked: string[] = [];
  const file = reader((path) => {
    asked.push(path);
    return Promise.resolve(
      path === "gone"
        ? new Response("", { status: 404 })
        : path === "busy"
          ? new Response("", { status: 503 })
          : path === "large"
            ? new Response("x", {
                headers: { "content-length": String(BYTES_MAX + 1) },
              })
            : new Response("x"),
    );
  });
  assert.equal(await file("gone"), "missing");
  assert.equal(await file("busy"), "failed");
  // It says how large it is, so none of it is read.
  assert.equal(await file("large"), "over");
  assert.deepEqual(await file("a"), bytes("x"));
  await file("a");
  assert.deepEqual(asked, ["gone", "busy", "large", "a"]);
  const rest = await Promise.all(
    Array.from({ length: FILES_MAX }, (_, i) => file(`p${String(i)}`)),
  );
  assert.equal(rest.filter((r) => r === "over").length, 4);
  assert.equal(asked.length, FILES_MAX);
});

void test("files that don't say how large they are take from one share, and nothing is asked for past it", async () => {
  const asked: string[] = [];
  const file = reader((path) => {
    asked.push(path);
    return Promise.resolve(new Response(new Uint8Array(60)));
  }, 100);
  assert.equal(typeof (await file("a")), "object");
  assert.equal(await file("b"), "over");
  assert.equal(await file("c"), "over");
  assert.deepEqual(asked, ["a", "b"]);
});

void test("a stylesheet has what it imports and names written in, each import once for the page", async () => {
  const files: Readonly<Record<string, string>> = {
    "site/base.css": 'p { background: url("dot.png") }',
    "site/dot.png": "dot",
    "site/self.css": `${'@import "self.css";'.repeat(16)} b { color: red }`,
  };
  const page = writing((path) =>
    Promise.resolve(files[path] === undefined ? "missing" : bytes(files[path])),
  );
  const style = (css: string) => styleWith(css, "site/site.css", page);
  assert.equal(
    await style('@import "base.css" print; @import "none.css"; a { top: 0 }'),
    '@media print {p { background: url("data:image/png;base64,ZG90") }} @import "none.css"; a { top: 0 }',
  );
  assert.equal(
    await style('@import "base.css"; i {}'),
    '@import "base.css"; i {}',
  );
  const own = await style('@import "self.css";');
  assert.equal(own.match(/color: red/g)?.length, 1);
});

void test("what one page is handed has a limit, however often its styles name the same picture", async () => {
  let left = 1_000;
  const page = writing(
    () => Promise.resolve(new Uint8Array(300)),
    (size) => size <= left && (left -= size) >= 0,
  );
  const css = await styleWith("a{b:url(p.png)}".repeat(9), "s.css", page);
  assert.equal(css.match(/data:/g)?.length, 2);
});

void test("no text a page can hold makes reading it slow", () => {
  const many = (text: string) => text.repeat(200_000 / text.length);
  const began = performance.now();
  for (const text of [
    " ",
    "url(",
    'url("',
    "url( ",
    "@import 'a'",
    "/*",
    "a,",
  ]) {
    urlsIn(many(text));
    setIn(many(text));
    void styleWith(
      many(text),
      "a.css",
      writing(() => Promise.resolve("failed")),
    );
  }
  // Seconds of room on a busy machine: written the slow way, one of these alone took a minute.
  assert.ok(performance.now() - began < 10_000);
});

void test("a page saved to send has what it shows in one file, and says what isn't in it (githost#1068)", async () => {
  const files: Readonly<Record<string, string>> = {
    "till/prices.html": `<!doctype html><title>Prices</title>
      <link rel="stylesheet" href="look/till.css" media="screen"><style>i::after { content: "</styl" "e>"; background: url(dot.png) }</style>
      <img src="tea.png" srcset="tea.png 1x, tea.png.webp 2x"><b style="background: url('dot.png')">Té</b>
      <img src="gone.png"><img src="https://example.com/far.png"><script src="sort.js"></script>
      <script>if (1 < 2) document.title = "</b>";</script><a href="cakes.html">Cakes</a>`,
    "till/look/till.css":
      'b { background: url("../dot.png"); content: "</style>" }',
    "till/dot.png": "dot",
    "till/tea.png": "tea",
    "till/tea.png.webp": "TEA",
  };
  const window = new JSDOM("").window;
  Reflect.set(globalThis, "DOMParser", window.DOMParser);
  const read = (path: string) =>
    Promise.resolve(
      files[path] === undefined
        ? new Response("", { status: 404 })
        : new Response(files[path]),
    );
  const saved = await savedPage(read, "till/prices.html");
  assert.ok(saved !== undefined);
  const { html, without, links } = saved;
  assert.ok(html.startsWith("\uFEFF<!doctype html>\n<html>"));
  assert.deepEqual([...without].toSorted(), ["gone.png", "sort.js"]);
  assert.equal(links, true);
  // As a browser with no githost reads it.
  const is = new window.DOMParser().parseFromString(html, "text/html");
  const [sheet, own] = [...is.querySelectorAll("style")];
  assert.equal(sheet?.getAttribute("media"), "screen");
  assert.match(
    sheet.textContent,
    /url\("data:image\/png;base64,ZG90"\).*<\\\/style>/,
  );
  assert.match(own?.textContent ?? "", /url\("data:image\/png;base64,ZG90"\)/);
  assert.equal(is.querySelector("link"), null);
  assert.equal(
    is.querySelector("img")?.getAttribute("srcset"),
    "data:image/png;base64,dGVh 1x, data:image/webp;base64,VEVB 2x",
  );
  assert.equal(
    is.querySelector("img")?.getAttribute("src"),
    "data:image/png;base64,dGVh",
  );
  assert.match(is.querySelector("b")?.getAttribute("style") ?? "", /ZG90/);
  assert.equal(is.querySelector("b")?.textContent, "Té");
  assert.equal(
    [...is.querySelectorAll("script")].at(-1)?.textContent,
    'if (1 < 2) document.title = "</b>";',
  );
  // One that can't be read is no page to send.
  assert.equal(await savedPage(read, "till/none.html"), undefined);
});

void test("a copy has its pictures however long the page is, and its own doctype (githost#1068)", async () => {
  const window = new JSDOM("").window;
  Reflect.set(globalThis, "DOMParser", window.DOMParser);
  const old = '<!doctype html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">';
  const cells = '<td style="text-align: right">1</td>'.repeat(1_200);
  const files: Readonly<Record<string, string>> = {
    "prices.html": `${old}<style>@import url("base.css") layer(base);</style><table><tr>${cells}</tr></table><img src="tea.png" srcset="tea.png 1x,cup.png 2x"><img src="gone.png">`,
    "base.css": "b { color: red }",
    "tea.png": "tea",
    "cup.png": "cup",
  };
  const saved = await savedPage(
    (path) =>
      Promise.resolve(
        files[path] === undefined
          ? new Response("", { status: 404 })
          : new Response(files[path]),
      ),
    "prices.html",
  );
  assert.ok(saved !== undefined);
  assert.ok(saved.html.startsWith(`\uFEFF${old}\n`));
  assert.deepEqual([...saved.without].toSorted(), ["base.css", "gone.png"]);
  const img = new window.DOMParser()
    .parseFromString(saved.html, "text/html")
    .querySelector("img");
  assert.equal(img?.getAttribute("src"), "data:image/png;base64,dGVh");
  assert.equal(
    img.getAttribute("srcset"),
    "data:image/png;base64,dGVh 1x, data:image/png;base64,Y3Vw 2x",
  );
});
