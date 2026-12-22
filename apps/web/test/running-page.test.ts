import assert from "node:assert/strict";
import { test } from "node:test";
import { KEEPS_MAX } from "../src/lib/code/page-frame.ts";
import { forgetPages, keptBeside } from "../src/lib/page-store.ts";
import { blockedWords, keptIn, linkIn } from "../src/lib/running-page.ts";

const HERE = "https://githost.example";

/** A store of these entries, as a browser's is. */
function storeOf(entries: Record<string, string>): Storage {
  const held = new Map(Object.entries(entries));
  return {
    getItem: (k) => held.get(k) ?? null,
    setItem: (k, v) => void held.set(k, v),
    removeItem: (k) => void held.delete(k),
    clear: () => {
      held.clear();
    },
    key: (i) => [...held.keys()][i] ?? null,
    get length() {
      return held.size;
    },
  };
}

void test("keptIn: only text by name, and no more than a page may keep", () => {
  assert.deepEqual(keptIn({ kept: { staples: "rice" } }), { staples: "rice" });
  assert.deepEqual(keptIn({ kept: {} }), {});
  for (const not of [
    null,
    "kept",
    {},
    { kept: null },
    { kept: ["rice"] },
    { kept: { staples: 3 } },
    { kept: { staples: { toString: "rice" } } },
    { kept: { staples: "x".repeat(KEEPS_MAX) } },
  ])
    assert.equal(keptIn(not), undefined);
  // A name that would be a prototype is a name like any other.
  const odd: unknown = JSON.parse('{"kept":{"__proto__":"x"}}');
  assert.deepEqual(Object.keys(keptIn(odd) ?? {}), ["__proto__"]);
});

void test("blockedWords: what wasn't loaded, by where it's from", () => {
  const said = (blocked: string, as: string) =>
    blockedWords({ blocked, as }, HERE);
  assert.equal(
    said("https://cdn.example.com/chart.js", "script-src-elem"),
    "This page asks for a script from cdn.example.com, which isn't loaded here.",
  );
  assert.equal(
    said(`${HERE}/mara/trip/style.css`, "style-src-elem"),
    "This page asks for another file, style.css, which isn't loaded here. A page made as one file works.",
  );
  assert.equal(said("eval", "script-src"), undefined);
  assert.equal(said("javascript:alert(1)", "script-src"), undefined);
  assert.equal(blockedWords({ blocked: 1 }, HERE), undefined);
});

void test("linkIn: a web address, and nothing a browser would run", () => {
  assert.equal(linkIn({ link: "https://a.example/b" })?.host, "a.example");
  for (const link of ["javascript:alert(1)", "data:text/html,x", "/here", 1])
    assert.equal(linkIn({ link }), undefined);
});

void test("signing out forgets what pages remembered for whoever was signed in", () => {
  const store = storeOf({
    "page:101:7:refs/heads/main:a.html": "{}",
    "page:0:7:refs/heads/main:a.html": "{}",
    theme: "dark",
  });
  assert.equal(
    keptBeside(store, "page:0:7:refs/heads/main:a.html"),
    "page:101:7:refs/heads/main:a.html".length + 2,
  );
  forgetPages(store);
  assert.equal(store.length, 2);
  assert.equal(store.getItem("page:101:7:refs/heads/main:a.html"), null);
});
