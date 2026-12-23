// lib/account/what-runs.ts: what an agent asks to do, whole, or not answered on githost at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  shownLines,
  startsAt,
  whatRuns,
} from "../src/lib/account/what-runs.ts";
import type { Piece } from "../src/lib/account/what-runs.ts";

const read = (line: readonly Piece[]): string =>
  line
    .flatMap((p) => ("together" in p ? p.together : p.apart))
    .map((p) => ("text" in p ? p.text : p.code))
    .join("");

void test("a command is shown as it is, with what else decides how it runs", () => {
  const r = whatRuns(
    "Bash",
    JSON.stringify({
      command: "ls",
      description: "List",
      timeout: 5,
      run_in_background: true,
      dangerouslyDisableSandbox: true,
    }),
  );
  assert.equal(r.kind, "command");
  assert.deepEqual(r.shown, [{ label: null, text: "ls" }]);
  assert.equal(r.also.length, 2);
});

void test("an edit and a new file are shown whole", () => {
  const edit = whatRuns(
    "Edit",
    JSON.stringify({
      file_path: "/a",
      old_string: "x",
      new_string: "",
      replace_all: true,
    }),
  );
  assert.equal(edit.path, "/a");
  assert.deepEqual(
    edit.shown.map((t) => t.text),
    ["x", ""],
  );
  assert.equal(edit.also.length, 1);
  const file = whatRuns(
    "Write",
    JSON.stringify({ file_path: "/a", content: "hello" }),
  );
  assert.deepEqual(
    file.shown.map((t) => t.text),
    ["hello"],
  );
});

void test("what the page can't show whole isn't answered on it", () => {
  for (const [tool, input] of [
    ["WebFetch", { url: "https://example.com" }],
    ["Bash", { command: "ls", somethingNew: true }],
    ["Bash", { command: ["ls"] }],
    ["Bash", { command: "ls", run_in_background: "yes" }],
    ["Edit", { file_path: "/a", old_string: "x" }],
    ["Write", { file_path: "/a", content: "x", mode: 493 }],
  ] as const)
    assert.equal(whatRuns(tool, JSON.stringify(input)).kind, "other");
  assert.equal(whatRuns("Bash", "not JSON").kind, "other");
  assert.equal(whatRuns("Bash", "[]").kind, "other");
});

void test("too long to carry, it still says what kind of thing it is", () => {
  const r = whatRuns("Write", null);
  assert.deepEqual([r.kind, r.shown], ["write", []]);
});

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
