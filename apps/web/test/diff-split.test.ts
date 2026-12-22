// A patch side by side (lib/diff.ts splitRows, githost/githost#294): what stands beside what.
import assert from "node:assert/strict";
import test from "node:test";
import { parsePatch, splitRows, type SplitRow } from "../src/lib/diff.ts";
import { editsOf } from "../src/lib/diff-marks.ts";

/** Each row as text: "old | new" by line numbers, "-" for nothing, or the hunk's header. */
function said(patch: string): string[] {
  const lines = parsePatch(patch);
  const n = (i: number | null, side: "old" | "new") => {
    if (i === null) return "-";
    const l = lines[i];
    return l === undefined || l.t === "hunk" || l.t === "meta"
      ? "?"
      : String(l[side]);
  };
  return splitRows(lines, editsOf(lines, { spaces: true }).became).map(
    (r: SplitRow) =>
      r.t === "pair" ? `${n(r.left, "old")} | ${n(r.right, "new")}` : r.t,
  );
}

void test("an unchanged line stands on both sides; removals stand beside the additions after them", () => {
  assert.deepEqual(said("@@ -1,4 +1,4 @@\n a\n-b\n-c\n+B\n+C\n d\n"), [
    "hunk",
    "1 | 1",
    "2 | 2",
    "3 | 3",
    "4 | 4",
  ]);
});

void test("the longer run's rest stands beside nothing", () => {
  assert.deepEqual(said("@@ -1,3 +1,2 @@\n a\n-b\n-c\n+B\n"), [
    "hunk",
    "1 | 1",
    "2 | 2",
    "3 | -",
  ]);
  assert.deepEqual(said("@@ -1,1 +1,3 @@\n a\n+b\n+c\n"), [
    "hunk",
    "1 | 1",
    "- | 2",
    "- | 3",
  ]);
});

void test("a removal after additions starts its own run, and each hunk and note keeps its place", () => {
  assert.deepEqual(
    said(
      "@@ -1,2 +1,2 @@\n+x\n-a\n b\n@@ -9 +9 @@\n-y\n+z\n\\ No newline at end of file\n",
    ),
    ["hunk", "- | 1", "1 | -", "2 | 2", "hunk", "9 | 9", "meta"],
  );
});

void test("an edited line stands beside what it became, whatever was put in above it", () => {
  assert.deepEqual(
    said(
      "@@ -1,2 +1,4 @@\n-const total = sum(rows);\n-return total;\n+// Rows nobody owns count too.\n+const all = rows.concat(lost);\n+const total = sum(all);\n+return total + 1;\n",
    ),
    ["hunk", "- | 1", "- | 2", "1 | 3", "2 | 4"],
  );
});

void test("lines that aren't alike stand line for line between those that are", () => {
  assert.deepEqual(
    said(
      "@@ -1,3 +1,4 @@\n-alpha();\n-const total = sum(rows);\n-omega();\n+one two;\n+three four;\n+const total = sum(all);\n+five six;\n",
    ),
    ["hunk", "1 | 1", "- | 2", "2 | 3", "3 | 4"],
  );
});
