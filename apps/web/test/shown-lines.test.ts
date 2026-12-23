// lib/account/shown-lines.ts: text to read before allowing it, with nothing hidden.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  shownLines,
  shownSteps,
  startsAt,
} from "../src/lib/account/shown-lines.ts";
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

void test("each step of a command begins on its own line, with every character still there", () => {
  const steps = (command: string) => {
    const lines = shownSteps(command).map((line) => line.map(read));
    assert.equal(lines.map((l) => l.join("")).join("\n"), command);
    return lines;
  };
  assert.deepEqual(
    steps(
      'git add a && git commit -m "x && y\n\nz; w" && git push 2>&1 && git push --delete b; ls',
    ),
    [
      ["git add a ", '&& git commit -m "x && y'],
      [""],
      ['z; w" ', "&& git push 2>&1 ", "&& git push --delete b; ", "ls"],
    ],
  );
  assert.deepEqual(steps("a || b & c ${D} &\n  && d # e && f\ng; h"), [
    ["a ", "|| b & ", "c ${D} &"],
    ["  && d # e && f"],
    ["g; ", "h"],
  ]);
  // What it can't read with certainty stays as it was written, from there on.
  assert.deepEqual(steps("a && b $(c; d) && e"), [["a ", "&& b $(c; d) && e"]]);
  assert.deepEqual(steps("cat <<E && b\nc && d\nE"), [
    ["cat <<E && b"],
    ["c && d"],
    ["E"],
  ]);
  assert.deepEqual(steps("echo 'a && b' \\&\\& \"$HOME && c\""), [
    ["echo 'a && b' \\&\\& \"$HOME && c\""],
  ]);
});
