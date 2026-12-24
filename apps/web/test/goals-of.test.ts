// lib/account/goals-of.ts: an agent's goals from the acts on them.
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Goal from "@githost/auth/goal";
import { goalsOf } from "../src/lib/account/goals-of.ts";

const base = (seq: number) => ({ seq, at: seq * 10, by: 1, version: 1 });
const set = (seq: number, sentence: string | null): Goal.ActShown => ({
  ...base(seq),
  kind: "set",
  goal: sentence === null ? null : { sentence, body: "", issue: null },
});
const claim = (seq: number): Goal.ActShown => ({
  ...base(seq),
  kind: "claim",
  evidence: [],
});
const call = (seq: number, verdict: Goal.Verdict): Goal.ActShown => ({
  ...base(seq),
  kind: "call",
  verdict,
  reason: "Because",
  evidence: [],
  overrules: null,
});
const ends = (
  acts: Goal.ActShown[],
  next: number | null = null,
  newest = true,
) => goalsOf(acts, next, newest).goals.map((g) => [g.sentence, g.ended]);

void test("each goal says how it ended, and the last is the one it has", () => {
  assert.deepEqual(
    ends([
      set(8, "d"),
      set(7, null),
      set(6, "c"),
      set(5, "b"),
      call(4, "done"),
      claim(3),
      call(2, "not_yet"),
      set(1, "a"),
    ]),
    [
      ["d", null],
      ["c", "taken-away"],
      ["b", "replaced"],
      ["a", "done"],
    ],
  );
  const [a] = goalsOf(
    [call(4, "done"), claim(3), call(2, "not_yet"), set(1, "a")],
    null,
    true,
  ).goals;
  assert.equal(a?.claimedAt, 30);
  assert.deepEqual(
    a.answers.map((x) => x.verdict),
    ["done", "not_yet"],
  );
});

void test("an answer that was a merge says of what (githost#1038)", () => {
  const merged: Goal.ActShown = {
    ...base(2),
    kind: "call",
    verdict: "done",
    reason: "Merged ines/maps#12.",
    evidence: [],
    overrules: null,
    pull: { what: "merged", repo: "ines/maps", number: 12, at: 20 },
  };
  const [a] = goalsOf([merged, set(1, "a")], null, true).goals;
  assert.deepEqual(a?.answers[0]?.pull, { repo: "ines/maps", number: 12 });
});

void test("a done that was overruled is its goal still", () => {
  assert.deepEqual(ends([call(4, "not_yet"), call(3, "done"), set(1, "a")]), [
    ["a", null],
  ]);
});

void test("on an older page, the first was replaced too", () => {
  assert.deepEqual(ends([set(3, "b"), set(1, "a")], null, false), [
    ["b", "replaced"],
    ["a", "replaced"],
  ]);
});

void test("acts whose goal is on the next page go with it, and a page always moves on", () => {
  const page = goalsOf([set(9, "b"), call(8, "done"), claim(7)], 7, true);
  assert.deepEqual(
    page.goals.map((g) => g.sentence),
    ["b"],
  );
  assert.equal(page.older, 9);
  assert.equal(goalsOf([claim(8), claim(7)], 7, true).older, 7);
  assert.equal(goalsOf([set(9, "b"), set(8, "a")], 8, true).older, 8);
  assert.equal(goalsOf([set(1, "a")], null, true).older, null);
});
