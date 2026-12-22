import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReviewComment } from "../src/lib/collab.ts";
import { threads, threadsByFile } from "../src/lib/threads.ts";

const said = (id: number, more: Partial<ReviewComment>): ReviewComment => ({
  id,
  pull_request_review_id: null,
  diff_hunk: "",
  path: "docs/tides.md",
  commit_id: "a".repeat(40),
  original_commit_id: "a".repeat(40),
  user: { login: "ada", type: "User" },
  body: "Which gauge?",
  created_at: "2026-12-18T10:00:00Z",
  updated_at: "2026-12-18T10:00:00Z",
  start_line: null,
  line: 3,
  original_line: 3,
  side: "RIGHT",
  subject_type: "line",
  outdated: false,
  reactions: {
    total_count: 0,
    "+1": 0,
    "-1": 0,
    laugh: 0,
    confused: 0,
    heart: 0,
    hooray: 0,
    rocket: 0,
    eyes: 0,
  },
  ...more,
});

void test("a thread is outdated when its repository says so, whatever head it was written against; one on a whole file has no line", () => {
  const [line, moved, file] = threads([
    said(1, {}),
    said(2, { line: null, outdated: true }),
    said(3, { line: null, original_line: null, subject_type: "file" }),
  ]);
  assert.deepEqual(
    [line, moved, file].map((t) => [t?.line, t?.file, t?.outdated]),
    [
      [3, false, false],
      [3, false, true],
      [null, true, false],
    ],
  );
});

void test("a file has the threads on its path, and those from before it was moved, unless another file has the old name", () => {
  const ts = threads([
    said(1, { path: "new.md" }),
    said(2, { path: "old.md" }),
    said(3, { path: "elsewhere.md" }),
  ]);
  const ids = (m: ReturnType<typeof threadsByFile>, f: string) =>
    m.get(f)?.map((t) => t.id);
  const moved = {
    filename: "new.md",
    status: "renamed",
    previous_filename: "old.md",
  };
  assert.deepEqual(ids(threadsByFile([moved], ts), "new.md"), [1, 2]);
  const both = threadsByFile(
    [moved, { filename: "old.md", status: "added" }],
    ts,
  );
  assert.deepEqual(ids(both, "new.md"), [1]);
  assert.deepEqual(ids(both, "old.md"), [2]);
  // A copy's original is still there: what was said of it isn't about the copy.
  assert.deepEqual(
    ids(threadsByFile([{ ...moved, status: "copied" }], ts), "new.md"),
    [1],
  );
});
