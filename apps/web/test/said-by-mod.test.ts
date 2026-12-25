// What a mod says, as a page reads it (githost#881).
import { test } from "node:test";
import assert from "node:assert/strict";
import { saidByMod, saidOnOneLine } from "../src/lib/repo/said-by-mod.ts";

const words = (text: string) => ({ code: false, text });
const code = (text: string) => ({ code: true, text });

const PATHS =
  "a.md:7 names a folder. Either:\n- write `~/` there;\n- or add `<!-- paths-ok -->` to its line.\nWith git, amend the commit.";

void test("a mod's lines stay apart, the ways to mend it are a list, and what to type is code", () => {
  assert.deepEqual(saidByMod(PATHS), [
    { line: [words("a.md:7 names a folder. Either:")] },
    {
      list: [
        [words("write "), code("~/"), words(" there;")],
        [words("or add "), code("<!-- paths-ok -->"), words(" to its line.")],
      ],
    },
    { line: [words("With git, amend the commit.")] },
  ]);
});

void test("nothing else in a mod's words is read: links, other Markdown, HTML and a lone backtick stay as typed", () => {
  for (const text of [
    "[here](https://example.com) **now** https://example.com",
    "<img src=x onerror=alert(1)>",
    "a ` alone",
    "`` twice",
    "-no list",
  ])
    assert.deepEqual(saidByMod(text), [{ line: [words(text)] }]);
  // A pair is on one line, never over two.
  assert.deepEqual(saidByMod("a `b\nc` d"), [
    { line: [words("a `b")] },
    { line: [words("c` d")] },
  ]);
});

void test("an empty line shows nothing, and ends a list", () => {
  assert.deepEqual(saidByMod("- a\n\n- b\n"), [
    { list: [[words("a")]] },
    { list: [[words("b")]] },
  ]);
  assert.deepEqual(saidByMod(""), []);
});

void test("where one line has to do, the lines read on", () => {
  assert.equal(
    saidOnOneLine(PATHS),
    "a.md:7 names a folder. Either: write `~/` there; or add `<!-- paths-ok -->` to its line. With git, amend the commit.",
  );
  assert.equal(saidOnOneLine("one - two"), "one - two");
});
