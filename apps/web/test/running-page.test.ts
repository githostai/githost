import assert from "node:assert/strict";
import { test } from "node:test";
import type { Commit } from "../src/lib/api.ts";
import { madeBy, standing } from "../src/lib/code/whose-page.ts";
import { KEEPS_MAX } from "../src/lib/code/page-frame.ts";
import { LEFT, forgetPages, keptBeside } from "../src/lib/page-store.ts";
import {
  blockedWords,
  keptIn,
  lineShift,
  linkIn,
  linkWords,
} from "../src/lib/running-page.ts";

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

void test("lineShift: down to the top of what's seen, and never past the page it's for", () => {
  assert.equal(lineShift(0, 0, 700), 0);
  // A phone's keyboard moved what's seen down.
  assert.equal(lineShift(260, 0, 700), 260);
  // Already in what's seen, or with the page it's for nearly gone.
  assert.equal(lineShift(20, 47, 700), 0);
  assert.equal(lineShift(260, 0, 100), 100);
  assert.equal(lineShift(0, -30, -30), 0);
});

void test("linkIn: a web address, and nothing a browser would run", () => {
  assert.equal(linkIn({ link: "https://a.example/b" })?.host, "a.example");
  for (const link of ["javascript:alert(1)", "data:text/html,x", "/here", 1])
    assert.equal(linkIn({ link }), undefined);
});

void test("a page's own words are cut in the line above it", () => {
  const long = "a".repeat(63);
  const words = blockedWords(
    { blocked: `https://${long}.${long}.evil.example/x`, as: "img-src" },
    HERE,
  );
  assert.ok(words !== undefined && words.length < 130, words);
  // Whose host it is stays.
  assert.match(words, /…a+\.evil\.example, which/);
  const file = blockedWords(
    { blocked: `${HERE}/${"Sign-in-again-".repeat(40)}`, as: "img-src" },
    HERE,
  );
  assert.ok(file !== undefined && file.length < 190, file);
  assert.deepEqual(linkWords(new URL("https://a.example/b"), HERE), {
    says: "This link leaves githost. ",
    open: "Open a.example",
  });
  assert.deepEqual(linkWords(new URL(`${HERE}/mara/trip`), HERE), {
    says: "This link goes to githost, at /mara/trip. ",
    open: "Open it",
  });
});

void test("madeBy: one person's only when every change is known to be theirs", () => {
  const sign = { name: "ada", email: "ada@example.com", at: 0 };
  const by = (agent: string | null): Commit => ({
    oid: "0".repeat(40),
    parents: [],
    author: sign,
    committer: sign,
    message: "The page",
    pushedBy: agent === null ? null : { agent, at: 0, ref: null },
  });
  assert.deepEqual(madeBy([by("ada"), by("ada")], true), {
    login: "ada",
    alone: true,
  });
  for (const [changes, all] of [
    [[by("ada"), by("bo")], true],
    [[by("ada"), by(null)], true],
    [[by("ada")], false],
  ] as const)
    assert.deepEqual(madeBy(changes, all), { login: "ada", alone: false });
  assert.equal(madeBy([by(null), by("ada")], true), null);
  assert.equal(madeBy([], true), null);
});

void test("standing: a pull request's version and a bare commit aren't said to be the repository's", () => {
  assert.deepEqual(standing("ada/trip", "refs/heads/main"), {
    from: null,
    place: "in ada/trip",
  });
  assert.deepEqual(standing("ada/trip", "refs/pull/9/head"), {
    from: "From pull request #9",
    place: "not part of ada/trip",
  });
  assert.deepEqual(standing("ada/trip", "refs/reviews/x"), {
    from: "From refs/reviews/x",
    place: "maybe not part of ada/trip",
  });
  for (const mine of ["refs/tags/v1", "trip", ""])
    assert.equal(standing("ada/trip", mine).from, null);
  for (const id of ["0123456789abcdef0123456789abcdef01234567", "0123456"])
    assert.deepEqual(standing("ada/trip", id), {
      from: "From commit 0123456",
      place: "maybe not part of ada/trip",
    });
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
  forgetPages(store, 7);
  // What a tab still open reads before it saves again.
  assert.equal(store.getItem(LEFT), "7");
  assert.equal(store.length, 3);
  assert.equal(store.getItem("page:101:7:refs/heads/main:a.html"), null);
});
