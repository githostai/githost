// What a pull request's author asks of whoever merges it, as the merge box and the merged card show it (lib/merge-asks.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asksFirst,
  asksHeading,
  mergeAsks,
  tickOf,
  tickValue,
} from "../src/lib/merge-asks.ts";

const BODY =
  "Says it.\n\n### Before you merge\n\n- [x] Set the key\n- [ ] Tell Maja\n\n### After you merge\n\n- [ ] Throw the old list away";
const at = {
  merged: false,
  writes: true,
  isPublic: false,
  relation: "none",
} as const;

void test("before the merge, that list whole; after it, what's left of it and the other", () => {
  assert.deepEqual(mergeAsks(BODY, at), {
    items: [
      { line: 4, text: "Set the key", done: true },
      { line: 5, text: "Tell Maja", done: false },
    ],
    more: 0,
    open: 1,
  });
  assert.deepEqual(
    mergeAsks(BODY, { ...at, merged: true })?.items.map((i) => i.text),
    ["Tell Maja", "Throw the old list away"],
  );
});

void test("it's shown to whoever may merge, and on a public repository only from people it knows", () => {
  assert.equal(mergeAsks(BODY, { ...at, writes: false }), undefined);
  assert.equal(mergeAsks(BODY, { ...at, isPublic: true }), undefined);
  assert.equal(
    mergeAsks(BODY, { ...at, isPublic: true, relation: "contributor" }),
    undefined,
  );
  assert.equal(
    mergeAsks(BODY, { ...at, isPublic: true, relation: "collaborator" })?.open,
    1,
  );
});

void test("nothing asked shows nothing, and a long list says how much more there is", () => {
  assert.equal(mergeAsks("Says it.", at), undefined);
  assert.equal(mergeAsks("### Before you merge\n\nNothing.", at), undefined);
  const long = mergeAsks(
    `## Before you merge\n${"- [ ] One more\n".repeat(7)}`,
    at,
  );
  assert.deepEqual([long?.items.length, long?.more, long?.open], [5, 2, 7]);
});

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
    "You've done what tide-tables asked, now that it's merged:",
  );
});

void test("a press says the box, and which way it goes", () => {
  const item = { line: 5, text: "Set it: `a:b`", done: false };
  assert.deepEqual(tickOf(tickValue(item)), { ...item, done: true });
  assert.equal(tickOf("maybe:5:x"), undefined);
});
