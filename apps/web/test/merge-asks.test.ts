// What a pull request's author asks of whoever merges it, as the merge box and the merged card show it (lib/merge-asks.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asksFirst,
  asksHeading,
  listedBeforeLive,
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

void test("once the change is live, a list from before that doesn't ask for it again (githost#1136)", () => {
  const live = [{ now: "live" as const, at: 50 }];
  assert.equal(listedBeforeLive(live, undefined), true);
  assert.equal(listedBeforeLive([{ now: "going", at: 50 }], undefined), false);
  assert.equal(listedBeforeLive([], undefined), false);
  // Its author has been over the list since; somebody else only ticked a box.
  assert.equal(listedBeforeLive(live, { at: 60, byAuthor: true }), false);
  assert.equal(listedBeforeLive(live, { at: 40, byAuthor: true }), true);
  assert.equal(listedBeforeLive(live, { at: 60, byAuthor: false }), true);
  const asks = { items: [], more: 0, open: 1 };
  assert.equal(
    asksHeading(asks, true, "tide-tables", true),
    "tide-tables listed this before the change went live:",
  );
  assert.equal(
    asksHeading({ ...asks, open: 0 }, true, "tide-tables", true),
    "You've done all that tide-tables asked:",
  );
});

void test("a press says the box, and which way it goes", () => {
  const item = { line: 5, text: "Set it: `a:b`", done: false };
  assert.deepEqual(tickOf(tickValue(item)), { ...item, done: true });
  assert.equal(tickOf("maybe:5:x"), undefined);
});
