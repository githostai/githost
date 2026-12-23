// The comments pinned to the top of a conversation, as the page lists them (lib/pinned.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pinnedRows, saysOf, withoutIds } from "../src/lib/pinned.ts";

const rows = (bodies: readonly string[], held: readonly number[] = []) =>
  pinnedRows(
    bodies.map((body, i) => ({
      comment: { id: i + 1, body, created_at: "2026-12-20T10:00:00Z" },
      before: `7.c.${String(i)}.30`,
      after: 20 + bodies.length - 1 - i,
    })),
    (c) => c,
    new Set(held),
    (cursor) => `/a/b/issues/1?timeline_after=${cursor}`,
  );

void test("a line or two shows whole, and anything longer by its first words", () => {
  const long = `**We keep the table.** ${"It reads well at every width. ".repeat(9)}`;
  const [one, two, list] = rows([
    "Friday, with the count turned off.",
    long,
    "Two things:\n\n- the index\n- the count",
  ]);
  assert.equal(one?.first, undefined);
  assert.match(two?.first ?? "", /^We keep the table\. It reads well/);
  assert.ok((two?.first ?? "").length <= 181);
  assert.match(list?.first ?? "", /^Two things: the index; the count$/);
});

void test("a list goes on after the words before it: what was decided is often in it", () => {
  const [plan, bare] = rows([
    "I've read all of this, and here's what we'll do.\n\n- **Storage** doesn't count.\n- Dates wrap\n- Rows stay\n\nThanks, all.",
    "- One\n- Two",
  ]);
  assert.match(
    plan?.first ?? "",
    /^I've read all of this, and here's what we'll do\. Storage doesn't count\. Dates wrap; Rows stay/,
  );
  assert.match(bare?.first ?? "", /One; Two$/);
});

void test("each links to its place: here when the page draws it, or on the page that opens there", () => {
  const [here, folded] = rows(["a", "b"], [1]);
  assert.equal(here?.href, "#issuecomment-1");
  assert.equal(
    folded?.href,
    "/a/b/issues/1?timeline_after=7.c.1.30#issuecomment-2",
  );
});

void test("an earlier one names the last later one that links to it, and never the other way", () => {
  const at = (id: number) =>
    `[this](https://x.test/a/b/issues/1#issuecomment-${String(id)})`;
  const got = rows([
    `Friday. Said in ${at(3)}.`,
    `Monday, changing ${at(1)}.`,
    `Tuesday, changing ${at(1)}, and see ${at(22)}.`,
  ]);
  assert.deepEqual(
    got.map((r) => r.later?.c.id),
    [3, undefined, undefined],
  );
});

void test("the earlier one quotes what the later one says where it links", () => {
  const link = "[what I said](https://x.test/a/b/issues/1#issuecomment-1)";
  assert.equal(
    saysOf(
      `Thanks, all.\n\nWe ship on Monday. This changes ${link}.\n\nMore.`,
      1,
    ),
    "We ship on Monday. This changes what I said.",
  );
  const before = "It reads well at every width we tried it at. ".repeat(6);
  assert.equal(
    saysOf(`${before}We ship on Monday. This changes ${link}.`, 1),
    "We ship on Monday. This changes what I said.",
  );
  assert.equal(
    saysOf(`Decided today\n- The count stays.\n- Monday, not ${link}.`, 1),
    "Decided today The count stays. Monday, not what I said.",
  );
  assert.ok(saysOf(`Monday, not ${link}. ${before}`, 1).length <= 141);
});

void test("only the last says how many comments came since", () => {
  assert.deepEqual(
    rows(["a", "b", "c"]).map((r) => r.since),
    [0, 0, 20],
  );
});

void test("a pinned copy loses its ids and nothing else", () => {
  assert.equal(
    withoutIds('<h2 id="user-content-a" dir="auto">A</h2><p>id="b"</p>'),
    '<h2 dir="auto">A</h2><p>id="b"</p>',
  );
  const link =
    '<a href="https://x.test" title=" id=" rel="nofollow noreferrer">x</a>';
  assert.equal(withoutIds(link), link);
  assert.equal(
    withoutIds('<input type="checkbox" checked id="t" disabled>'),
    '<input type="checkbox" checked disabled>',
  );
  assert.equal(withoutIds(undefined), undefined);
});
