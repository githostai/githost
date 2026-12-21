// lib/visible-name.ts: a name with nothing hidden in it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleName, visibleParts } from "../src/lib/visible-name.ts";

void test("an override, a newline or an isolate is written as its code, where it is", () => {
  assert.equal(visibleName("evil\u202Egpj.exe"), "evil\\u202Egpj.exe");
  assert.equal(visibleName("a\nb\u0000"), "a\\u000Ab\\u0000");
  assert.equal(visibleName("\u2067x\u2069"), "\\u2067x\\u2069");
  assert.deepEqual(visibleParts("evil\u202Egpj.exe"), [
    { text: "evil" },
    { code: "\\u202E" },
    { text: "gpj.exe" },
  ]);
});

void test("everything else stays as it is, other scripts and emoji included", () => {
  for (const name of [
    "src/app.ts",
    "שלום.md",
    "日本語/ファイル.txt",
    "notes 🌊.md",
    "",
  ])
    assert.deepEqual(visibleName(name), name);
  assert.deepEqual(visibleParts(""), []);
});
