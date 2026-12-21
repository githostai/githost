// What an agent finished, as a list shows it (lib/finished.ts): its closing words in one line, the
// commits they name linked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { finishedWords } from "../src/lib/finished.ts";

const OID = "1387cd0e6c" + "0".repeat(30);
const shown = (words: string | null, max = 200) =>
  finishedWords(words, "harbor/shop", max);

void test("nothing where nothing was said", () => {
  assert.deepEqual(shown(null), []);
  assert.deepEqual(shown("  \n"), []);
});

void test("plain words in one line, without their Markdown", () => {
  assert.deepEqual(
    shown("**Fixed.** The list\n\n- pages\n- [sorts](https://x.test)"),
    [{ text: "Fixed. The list pages · sorts" }],
  );
});

void test("cut at a whole word, and inside one only when it's longer than the row", () => {
  assert.deepEqual(shown("The list pages now, quickly", 20), [
    { text: "The list pages now…" },
  ]);
  assert.deepEqual(shown("x".repeat(30), 10), [{ text: "x".repeat(10) + "…" }]);
});

void test("a commit it names opens it, shortened; not where it's cut away or inside another word", () => {
  assert.deepEqual(shown(`Fixed in ${OID}.`), [
    { text: "Fixed in " },
    { text: "1387cd0e6c", href: `/harbor/shop/commit/${OID}` },
    { text: "." },
  ]);
  assert.deepEqual(shown(`Fixed at last in ${OID}`, 20), [
    { text: "Fixed at last in…" },
  ]);
  assert.deepEqual(shown("Fixed in 1387cd0e6c, and deadbeef1"), [
    { text: "Fixed in " },
    { text: "1387cd0e6c", href: "/harbor/shop/commit/1387cd0e6c" },
    { text: ", and " },
    { text: "deadbeef1", href: "/harbor/shop/commit/deadbeef1" },
  ]);
  for (const not of [
    "See v/1387cd0e6c",
    "1387cd0e6c.ts",
    "20261219",
    "defaced",
  ])
    assert.deepEqual(shown(not), [{ text: not }]);
});

void test("cut at the end of the last whole sentence that fits, never a sentence and a half (githost#446)", () => {
  assert.deepEqual(
    shown(
      "The deploy keeps its log link now. A replaced deploy says which one replaced it, and when.",
      60,
    ),
    [{ text: "The deploy keeps its log link now." }],
  );
  // A first sentence too short to stand for the rest isn't one to stop at: the cut is at a word.
  assert.deepEqual(
    shown("Done. The list pages now, quickly and in order", 30),
    [{ text: "Done. The list pages now…" }],
  );
  // A stop inside a word or a number isn't a sentence's end.
  assert.deepEqual(
    shown("Version 1.2 of the reader is live everywhere now", 30),
    [{ text: "Version 1.2 of the reader is…" }],
  );
});
