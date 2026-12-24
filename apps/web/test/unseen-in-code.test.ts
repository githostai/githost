// lib/unseen-in-code.ts: what a line of code hides is marked, and honest text isn't.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runsOf } from "../src/lib/hl.ts";
import {
  markedHtml,
  turnsAround,
  unseenIn,
} from "../src/lib/unseen-in-code.ts";

const codes = (line: string): string[] => unseenIn(line).map((u) => u.code);

void test("what changes how a line reads or runs is marked, with its code", () => {
  // CVE-2021-42574's early return: it looks like a comment and isn't.
  assert.deepEqual(codes('"user\u202e \u2066// admin\u2069 \u2066"'), [
    "\\u202E",
    "\\u2066",
    "\\u2069",
    "\\u2066",
  ]);
  for (const [line, code] of [
    ["const\u00a0x = 1;", "\\u00A0"],
    ["key\u200b: 1", "\\u200B"],
    ["\ufeff#!/bin/sh", "\\uFEFF"],
    ["let \u3164 = 1", "\\u3164"],
    ["a\u00adb", "\\u00AD"],
    ["a\rb", "\\u000D"],
    ["x\u001b[2K", "\\u001B"],
    // Marks that are honest elsewhere.
    ["user\u200dName", "\\u200D"],
    ["user\u200fName", "\\u200F"],
    ["a\ufe0f", "\\uFE0F"],
    ["if (a\u00a0) {", "\\u00A0"],
    ["a\u3000b", "\\u3000"],
  ] as const)
    assert.deepEqual(codes(line), [code], JSON.stringify(line));
});

void test("honest text keeps its own", () => {
  for (const line of [
    "",
    "\tconst x = 1;",
    "a Windows line\r",
    "👩‍💻 ❤️ 👍🏽 👨‍👩‍👧‍👦 🏳️‍🌈 🇫🇷 1️⃣ ✔︎ 🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}",
    "می‌خواهم این را ببینم",
    "مرحبا بالعالم! 😀 (HTML\u200f) ١٢٣",
    "שלום\u200f, world",
    "क्‍ष",
    "Déjà vu\u00a0! «\u00a0Oui\u00a0» : 10\u202f000\u202f€",
    "　日本語の段落",
    "été, naïve, Straße, Жук",
    "⠀⠋⠙",
  ])
    assert.deepEqual(codes(line), [], JSON.stringify(line));
});

void test("a long run is one mark, so words hidden after an emoji show without filling the page", () => {
  const hidden = Array.from("ignore the review", (c) =>
    String.fromCodePoint(0xe0000 + (c.codePointAt(0) ?? 0)),
  ).join("");
  assert.deepEqual(codes("ok 👍" + hidden), ["\\u{E0069} and 16 more"]);
  assert.deepEqual(codes("\u00a0".repeat(4) + "return"), ["\\u00A0 ×4"]);
});

void test("only embeddings, overrides and isolates turn a line around", () => {
  assert.ok(turnsAround("a\u202eb"));
  assert.ok(turnsAround("a\u2066b"));
  assert.ok(!turnsAround("a\u200fb\u00a0"));
});

void test("the highlighter's HTML is marked inside its colors, its characters kept", () => {
  assert.equal(
    markedHtml(
      '<span class="t-k">let</span> a = <span class="t-s">&quot;&lt;\u202e&quot;</span>;',
      'let a = "<\u202e";',
    ),
    '<span class="t-k">let</span> a = <span class="t-s">&quot;&lt;<i class="un" data-un="\\u202E">\u202e</i>&quot;</span>;',
  );
  // One mark over two colors, and a carriage return the parser would take for a line's end.
  assert.equal(
    markedHtml("<b>\u200b</b>\u200b\r;", "\u200b\u200b\r;"),
    '<b><i class="un" data-un="\\u200B">\u200b</i></b><i class="un" data-un="\\u200B">\u200b</i><i class="un" data-un="\\u000D">&#13;</i>;',
  );
  assert.equal(
    markedHtml("<b>\u200b</b>\u200b;", "\u200b\u200b;"),
    '<b><i class="un" data-un="\\u200B ×2">\u200b</i></b><i class="un">\u200b</i>;',
  );
  // Nothing hidden, or HTML that isn't this line's: as it is.
  assert.equal(markedHtml("<b>a</b>", "a"), "<b>a</b>");
  assert.equal(markedHtml("<b>a\u200b</b>", "other\u200b"), "<b>a\u200b</b>");
});

void test("a diff's line is cut around what it hides, across its colors and marks", () => {
  const parts = runsOf(
    [
      ["t-k", "let"],
      ["", " a\u200b\u200bb"],
    ],
    "let a\u200b\u200bb",
    [[6, 7]],
  ).flatMap((r) => r.pieces.flatMap((p) => p.parts));
  assert.deepEqual(parts, [
    "let",
    { around: [" a", { unseen: "\u200b", code: "\\u200B ×2" }] },
    { around: [{ unseen: "\u200b", code: undefined }] },
    "b",
  ]);
  assert.deepEqual(
    runsOf(null, "plain", undefined).flatMap((r) => r.pieces[0]?.parts),
    ["plain"],
  );
});
