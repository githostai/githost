// lib/account/shown-lines.ts: text to read before allowing it, with nothing hidden.
import assert from "node:assert/strict";
import { test } from "node:test";
import { shownLines, startsAt } from "../src/lib/account/shown-lines.ts";
import type { Piece } from "../src/lib/account/shown-lines.ts";

const read = (line: readonly Piece[]): string =>
  line
    .flatMap((p) => ("together" in p ? p.together : p.apart))
    .map((p) => ("text" in p ? p.text : p.code))
    .join("");

void test("lines hold every character, and those that don't show are codes", () => {
  const text = "cd a &&\n\n  rm -rf\u00A0b --out x\ty\u200B\r";
  assert.deepEqual(shownLines(text).map(read), [
    "cd a &&",
    "",
    "  rm -rf\\u00A0b --out x\ty\\u200B\\u000D",
  ]);
  for (const c of [
    "\u2060",
    "\u00AD",
    "\uFEFF",
    "\u202E",
    "\u2800",
    "\u3000",
    "\uD800",
  ])
    assert.match(shownLines(`a${c}b`).map(read).join(""), /^a\\u[0-9A-F]{4}b$/);
  assert.equal(shownLines("a\u{E0041}").map(read).join(""), "a\\u{E0041}");
});

void test("a line says how far in it starts, tabs counted, up to a limit", () => {
  const at = (text: string) => shownLines(text).map(startsAt);
  assert.deepEqual(at("a\n  b\n\tc\n \td\n"), [0, 2, 4, 4, 0]);
  assert.deepEqual(at(`${" ".repeat(40)}x`), [16]);
});
