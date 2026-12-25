// What a pull request's author asks of whoever merges it, as the merge box and the merged card show it (lib/merge-asks.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asksFirst,
  asksHeading,
  tickOf,
  tickValue,
} from "../src/lib/merge-asks.ts";

void test("the words name who asks, but for the reader's own", () => {
  assert.equal(
    asksFirst(1, "tide-tables"),
    "tide-tables asks one thing of you first.",
  );
  assert.equal(
    asksFirst(7, undefined),
    "You left yourself 7 things to do first.",
  );
  const asks = { items: [], more: 0, open: 1 };
  assert.equal(
    asksHeading(asks, true, "tide-tables"),
    "Still yours to do, says tide-tables:",
  );
  assert.equal(
    asksHeading({ ...asks, open: 0 }, true, "tide-tables"),
    "You've done all that tide-tables asked:",
  );
});

void test("a press says the box, and which way it goes", () => {
  const item = { line: 5, text: "Set it: `a:b`", done: false };
  assert.deepEqual(tickOf(tickValue(item)), { ...item, done: true });
  assert.equal(tickOf("maybe:5:x"), undefined);
});
