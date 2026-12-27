import assert from "node:assert/strict";
import { test } from "node:test";
import { goingAlong } from "../src/lib/going-along.ts";

const step = (oid: string, message: string, ...parents: string[]) => ({
  oid,
  message,
  parents,
});
const mine = { number: 7, commit: "m7" };
const own = step("m7", "Merge pull request #7: Hours\n\nInto main", "a", "h1");
const onlyMine = [step("h1", "Say the hours", "a"), own];

void test("each step of the branch is one change, the newest first, and a merge's own commits aren't counted", () => {
  const commits = [
    ...onlyMine,
    step("b1", "wip", "a"),
    step("b2", "more", "b1"),
    step("m8", "Merge pull request #8: Dogs are welcome\n", "m7", "b2"),
    step("s9", "Parking is free (#9)\n\nAll day.", "m8"),
    step("g10", "Merge pull request #10 from ada/x\n\nThe map", "s9", "z"),
    step("p", "Fix a typo\n", "g10"),
  ];
  assert.deepEqual(goingAlong(commits, 8, "p", mine), [
    { title: "Fix a typo", commit: "p", pull: null },
    { title: "The map", commit: "g10", pull: 10 },
    { title: "Parking is free", commit: "s9", pull: 9 },
    { title: "Dogs are welcome", commit: "m8", pull: 8 },
  ]);
});

void test("alone, nothing goes along", () => {
  assert.deepEqual(goingAlong(onlyMine, 2, "m7", mine), []);
});

void test("what's online has it already, or the branch hasn't: there's nothing to ask for", () => {
  assert.equal(goingAlong([], 0, "m7", mine), "gone");
  assert.equal(goingAlong([step("x", "Other", "a")], 1, "x", mine), "gone");
});

void test("it isn't said how many where that can't be told", () => {
  // More than were read.
  assert.equal(goingAlong(onlyMine, 251, "m7", mine), undefined);
  // Merged by rebasing: which commits are its own isn't known.
  const rebased = [step("r1", "One", "a"), step("m7", "Two", "r1")];
  assert.equal(goingAlong(rebased, 2, "m7", mine), undefined);
  // Merged into a branch that another merge brought in.
  const inside = [...onlyMine, step("o", "Merge x", "a", "m7")];
  assert.equal(goingAlong(inside, 3, "o", mine), undefined);
});

void test("a squash is one step", () => {
  const squashed = [step("m7", "Hours (#7)\n", "a"), step("n", "Lamps", "m7")];
  assert.deepEqual(goingAlong(squashed, 2, "n", mine), [
    { title: "Lamps", commit: "n", pull: null },
  ]);
});
