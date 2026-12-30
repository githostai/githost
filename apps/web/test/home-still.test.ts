// What stands still on Home (lib/home/still.ts, githost/githost#1197): agents' changes nobody has moved for an hour.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mineAnswer } from "../src/lib/home/mine-words.ts";
import { stillOf, stillWords } from "../src/lib/home/still.ts";
import type { WaitingRow } from "../src/lib/home/waiting.ts";

const change = {
  accountId: 1,
  repoId: 5,
  number: 4,
  title: "Move the fair to the meadow",
  since: 10,
  waits: "review" as const,
  on: [2],
};
const names = new Map([[5, "sam/fair"]]);
const logins = new Map([
  [1, "oss/fair-place"],
  [2, "oss/fair-lead"],
]);
const from = {
  names,
  links: new Map(),
  login: (id: number) => logins.get(id) ?? "",
  waiting: [],
};
const link = (state: "open" | "merged") =>
  new Map([
    [
      "sam/fair#4",
      { repo: "sam/fair", title: "Renamed", isPull: true, state } as const,
    ],
  ]);

void test("a change that stands still says whose it is and whom it waits for", () => {
  const [row] = stillOf({ pulls: [change], more: 0 }, from).rows;
  assert.equal(row?.href, "/sam/fair/pull/4");
  assert.equal(row.waits, "waits for a review by fair-lead");
  const waits = (over: object) =>
    stillOf({ pulls: [{ ...change, ...over }], more: 0 }, from).rows[0]?.waits;
  assert.equal(waits({ on: [] }), "asked nobody to look at it");
  assert.match(waits({ waits: "author", on: [] }) ?? "", /something to do/);
  assert.match(waits({ waits: "merge", on: [] }) ?? "", /to merge it/);
  // In conflict since, with nobody asked to look at it, or sent back: its agent isn't woken for that.
  const author = { waits: "author" as const, on: [] };
  const inConflict = { ...author, inConflict: true as const };
  assert.equal(
    waits(inConflict),
    "isn't at work, and another change has put this one in conflict",
  );
  assert.equal(
    waits({ ...inConflict, sentBack: true }),
    "was asked for changes, and another change has put this one in conflict",
  );
  assert.equal(
    waits({ ...author, sentBack: true }),
    "was asked for changes, and isn't at work",
  );
  const says = (mergeState: "dirty" | "clean") =>
    stillOf(
      { pulls: [{ ...change, ...inConflict }], more: 0 },
      {
        ...from,
        links: new Map(
          [...link("open")].map(([k, v]) => [k, { ...v, mergeState }]),
        ),
      },
    ).rows[0]?.waits;
  assert.match(says("dirty") ?? "", /in conflict/);
  assert.match(says("clean") ?? "", /something to do/);
});

void test("it goes once it's merged, out of sight, or waits for the reader by name", () => {
  const rows = (over: object) =>
    stillOf({ pulls: [change], more: 2 }, { ...from, ...over });
  assert.equal(rows({ links: link("open") }).rows[0]?.title, "Renamed");
  assert.deepEqual(rows({ links: link("merged") }), { rows: [], more: 0 });
  assert.deepEqual(rows({ links: new Map([["sam/fair#4", null]]) }).rows, []);
  assert.deepEqual(rows({ names: new Map() }).rows, []);
  // What an agent asked on calls a pull request an issue.
  const asked: Pick<WaitingRow, "on"> = {
    on: { title: "", href: "/sam/fair/issues/4#issuecomment-1" },
  };
  assert.deepEqual(rows({ waiting: [asked] }).rows, []);
});

void test("of an organization's, only what the reader may merge stands, three by name with their own and the rest counted (githost#1207)", () => {
  const at = (mayMerge: true | undefined) => {
    const now = link("open").get("sam/fair#4");
    assert.ok(now !== undefined);
    return new Map([["sam/fair#4", { ...now, mayMerge }]]);
  };
  const told = { ...change, elsewhere: true as const };
  const rows = (over: object) =>
    stillOf({ pulls: [told], more: 0 }, { ...from, ...over }).rows;
  assert.equal(rows({ links: at(true) }).length, 1);
  assert.deepEqual(rows({ links: at(undefined) }), []);
  // Where the repository didn't answer, what the reader was told stands.
  assert.equal(rows({}).length, 1);
  const many = [4, 5, 6, 7, 8].map((number) => ({ ...change, number }));
  const all = stillOf({ pulls: many, more: 2 }, from);
  assert.equal(all.rows.length, 3);
  assert.equal(all.more, 4);
});

void test("Home's first line says it in place of nothing's waiting", () => {
  const says = (more: number) =>
    stillWords(stillOf({ pulls: [change], more }, from));
  assert.equal(says(0), "1 change hasn't moved for an hour.");
  assert.equal(says(4), "5 changes haven't moved for an hour.");
  const none = {
    ready: 0,
    readyUnread: false,
    pulls: [],
    morePulls: false,
    unread: 0,
  };
  assert.equal(mineAnswer({ ...none, still: says(0) }), says(0));
  assert.equal(
    mineAnswer({ ...none, still: "" }),
    "Nothing's waiting for you.",
  );
});
