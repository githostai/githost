// What a form of labels or assignees changes of what it was drawn with, and says it did (lib/form-changes.ts, githost#1170).
import assert from "node:assert/strict";
import { test } from "node:test";
import { changedOf, changeSaid } from "../src/lib/form-changes.ts";

const LABELS = ["Added", "Took off"] as const;
const said = (was: readonly string[], now: readonly string[]): string =>
  changeSaid(changedOf(was, now), LABELS, "Nothing.");

void test("only what differs from what it was drawn with is a change, and a name is the same in any case", () => {
  assert.deepEqual(changedOf(["bug", "old"], ["Bug", "new"]), {
    added: ["new"],
    gone: ["old"],
  });
  assert.deepEqual(changedOf([], []), { added: [], gone: [] });
});

void test("it says what it did, and that it did nothing", () => {
  assert.equal(
    said(["bug", "old"], ["bug", "a", "b"]),
    "Added a, b. Took off old.",
  );
  assert.equal(said(["bug"], []), "Took off bug.");
  assert.equal(said(["bug"], ["BUG"]), "Nothing.");
});
