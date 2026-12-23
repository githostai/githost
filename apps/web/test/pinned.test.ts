// The comments pinned to the top of a conversation, as the page lists them (lib/pinned.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pinnedRows } from "../src/lib/pinned.ts";

const rows = (bodies: readonly string[], held: readonly number[] = []) =>
  pinnedRows(
    bodies.map((body, i) => ({
      comment: { id: i + 1, body, created_at: "2026-12-20T10:00:00Z" },
      before: `7.c.${String(i)}.30`,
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
    got.map((r) => r.later?.id),
    [3, undefined, undefined],
  );
});
