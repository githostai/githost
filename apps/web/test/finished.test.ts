// What an agent finished, as a list shows it (lib/finished.ts): its closing words in one line, the
// commits they name linked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { finishedWords } from "../src/lib/finished.ts";

const OID = "1387cd0e6c" + "0".repeat(30);
const shown = (
  words: string | null,
  max = 200,
  named: { as: string; oid: string }[] = [],
) => finishedWords({ words, named }, "harbor/shop", max);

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
  const named = [{ as: OID, oid: OID }];
  assert.deepEqual(shown(`Fixed in ${OID}.`, 200, named), [
    { text: "Fixed in " },
    { text: "1387cd0e6c", href: `/harbor/shop/commit/${OID}` },
    { text: "." },
  ]);
  assert.deepEqual(shown(`Fixed at last in ${OID}`, 20, named), [
    { text: "Fixed at last in…" },
  ]);
  assert.deepEqual(
    shown("See v/1387cd0e6c", 200, [{ as: "1387cd0e6c", oid: OID }]),
    [{ text: "See v/1387cd0e6c" }],
  );
});
