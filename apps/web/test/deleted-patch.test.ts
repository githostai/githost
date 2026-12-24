import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePatch } from "../src/lib/diff.ts";
import { DELETED_SHOWN, deletedPatch } from "../src/lib/repo/deleted-patch.ts";
import { isWorkflow } from "../src/lib/repo/file-names.ts";

void test("deleting a file removes every line, numbered from its first", () => {
  const { patch, lines, more } = deletedPatch("one\r\n\r\n- three\n");
  assert.equal(lines, 3);
  assert.equal(more, 0);
  assert.deepEqual(parsePatch(patch).slice(1), [
    { t: "del", old: 1, new: null, text: "one" },
    { t: "del", old: 2, new: null, text: "" },
    { t: "del", old: 3, new: null, text: "- three" },
  ]);
  assert.equal(deletedPatch("no newline").lines, 1);
  assert.deepEqual(deletedPatch(""), { patch: "", lines: 0, more: 0 });
});

void test("a long file shows its first lines, and says how many more go", () => {
  const long = deletedPatch("x\n".repeat(DELETED_SHOWN + 7));
  assert.equal(long.lines, DELETED_SHOWN + 7);
  assert.equal(long.more, 7);
  assert.equal(parsePatch(long.patch).length, DELETED_SHOWN + 1);
});

void test("a workflow is a YAML file directly in .github/workflows", () => {
  assert.equal(isWorkflow(".github/workflows/ci.yml"), true);
  assert.equal(isWorkflow(".github/workflows/ci.yaml"), true);
  assert.equal(isWorkflow(".github/workflows/old/ci.yml"), false);
  assert.equal(isWorkflow("docs/.github/workflows/ci.yml"), false);
});
