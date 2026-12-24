// The files beside a page that runs (lib/page-files.ts): which its source names, and how much is read.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BYTES_MAX,
  FILES_MAX,
  pathNamed,
  reader,
  setIn,
  urlsIn,
} from "../src/lib/page-files.ts";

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
});

void test("each file is read once, no more than a page's share, and one too large is let go as it comes", async () => {
  const asked: string[] = [];
  const file = reader((path) => {
    asked.push(path);
    return Promise.resolve(
      path === "gone"
        ? new Response("", { status: 404 })
        : path === "busy"
          ? new Response("", { status: 503 })
          : path === "large"
            ? new Response(new Uint8Array(BYTES_MAX + 1))
            : new Response("x"),
    );
  });
  assert.equal(await file("gone"), "missing");
  assert.equal(await file("busy"), "failed");
  assert.equal(await file("large"), "over");
  // What the large one took is given back.
  assert.deepEqual(await file("a"), new TextEncoder().encode("x"));
  await file("a");
  assert.deepEqual(asked, ["gone", "busy", "large", "a"]);
  const rest = await Promise.all(
    Array.from({ length: FILES_MAX }, (_, i) => file(`p${String(i)}`)),
  );
  assert.equal(rest.filter((r) => r === "over").length, 4);
  assert.equal(asked.length, FILES_MAX);
});
