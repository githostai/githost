import assert from "node:assert/strict";
import { test } from "node:test";
import {
  changedThere,
  type FileChanged,
  shownSince,
} from "../src/lib/workspace/app-stale.ts";

const saved: FileChanged = { path: "a.ts", n: 3, here: true, at: 10_000 };

void test("a file saved on the page and told back by the machine is one change", () => {
  assert.equal(changedThere(saved, "a.ts", 11_000), saved);
});

void test("another file's change, or the same one's later, is a change of its own", () => {
  assert.deepEqual(changedThere(saved, "b.ts", 11_000), {
    path: "b.ts",
    n: 4,
    here: false,
    at: 11_000,
  });
  assert.equal(changedThere(saved, "a.ts", 60_000).n, 4);
});

void test("an app that showed an agent's change before the page heard of it has shown it", () => {
  const its = changedThere(saved, "b.ts", 60_000);
  assert.ok(58_000 > shownSince(its));
  // One saved here is known at once, so a picture from two seconds before is of the app as it was.
  assert.ok(58_000 < shownSince({ ...its, here: true }));
});
