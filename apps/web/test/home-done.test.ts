import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DONE_SHOWN,
  doneBeside,
  doneOf,
  sameTitle,
  type Done,
} from "../src/lib/home/done.ts";

const one = (number: number): Done => ({
  repo: "ada/trip",
  number,
  title: `Work ${String(number)}`,
  pull: null,
  see: null,
  at: 100 - number,
});
const some = (n: number): readonly Done[] =>
  Array.from({ length: n }, (_, i) => one(i + 1));

void test("what's ready to use isn't listed again as done, and the list says how many it leaves (githost#1135)", () => {
  const ready = [{ repo: "ada/trip", number: 2 }];
  const { done, doneLeft } = doneBeside(some(DONE_SHOWN + 3), ready, false);
  assert.deepEqual(
    done.map((d) => d.number),
    [1, 3, 4, 5, 6],
  );
  assert.equal(doneLeft, 2);
  assert.equal(doneBeside(some(DONE_SHOWN + 1), ready, false).doneLeft, 0);
  assert.deepEqual(doneBeside([one(2)], ready, false), {
    done: [],
    doneLeft: 0,
  });
  // The same number in another repository is something else.
  assert.equal(
    doneBeside([one(2)], [{ repo: "ada/boat", number: 2 }], false).done.length,
    1,
  );
  // More than anybody counted.
  assert.equal(doneBeside(some(3), ready, true).doneLeft, null);
});

void test("a pull request that goes by its issue's title is known, so it's said once (githost#1135)", () => {
  assert.equal(sameTitle("Add a map", "Add a map "), true);
  assert.equal(sameTitle("Add a map", "add a map"), true);
  assert.equal(sameTitle("People can't find us", "Add a map"), false);
});

void test("an issue closed by a push leads to the commit, and one in a repository the viewer doesn't read isn't there (githost#1114)", () => {
  const closed = {
    repository_id: 7,
    issue: { number: 6, title: "Read a header row" },
    pull_number: null,
    pull_title: null,
    commit_id: "e".repeat(40),
    comment_id: null,
    closed_at: "2026-12-26T10:00:00Z",
  };
  const done = doneOf(
    [closed, { ...closed, repository_id: 8 }],
    new Map([[7, "ada/trip"]]),
  );
  assert.equal(done.length, 1);
  assert.deepEqual(done[0]?.see, {
    href: `/ada/trip/commit/${"e".repeat(40)}`,
    words: "See what changed",
  });
});
