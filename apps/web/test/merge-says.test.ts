// The merge box says what githost knows, and never sounds like a verdict on the work (githost#1099).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approvalsOf,
  besideOverlaps,
  mergeSays,
  saidYes,
  testedBy,
} from "../src/lib/merge-says.ts";

const by = (login: string, type: "User" | "Bot", state = "APPROVED") => ({
  state,
  user: { login, type },
});
const nobody = approvalsOf([by("mara", "User", "COMMENTED")]);
const person = approvalsOf([by("mara", "User"), by("mara/rates", "Bot")]);

void test("with no checks and no approval, it says that nothing has tested it and who judges it, and isn't green", () => {
  assert.equal(testedBy([], []), "none");
  assert.equal(
    mergeSays("none", nobody),
    "No checks ran, so nothing has tested it. Whether the work is right is for you to judge.",
  );
  assert.equal(saidYes("none", nobody), false);
});

void test("checks that passed are said and are green, and still aren't a verdict on the work", () => {
  assert.equal(
    testedBy([{ name: "gate", conclusion: "success" }], []),
    "passed",
  );
  assert.equal(testedBy([], [{ state: "success" }]), "passed");
  assert.equal(
    mergeSays("passed", nobody),
    "Its checks passed. Whether the work is right is for you to judge.",
  );
  assert.equal(saidYes("passed", nobody), true);
});

void test("githost's own note of overlapping work isn't a test, and a skipped check doesn't pass", () => {
  assert.equal(
    testedBy([{ name: "overlaps", conclusion: "success" }], []),
    "none",
  );
  assert.equal(
    testedBy([{ name: "gate", conclusion: "skipped" }], []),
    "quiet",
  );
  assert.equal(
    mergeSays("quiet", nobody),
    "Whether the work is right is for you to judge.",
  );
});

void test("somebody who may not read the checks isn't told that none ran", () => {
  assert.equal(testedBy(null, []), "unread");
  assert.doesNotMatch(mergeSays("unread", nobody), /check/);
});

void test("once somebody has approved it, the judging isn't handed to the reader again", () => {
  assert.equal(mergeSays("passed", person), "Its checks passed.");
  assert.equal(saidYes("none", person), true);
});

void test("an agent's approval is named as one, and leaves the judging to whoever merges", () => {
  const one = approvalsOf([by("mara/rates-checker", "Bot")]);
  assert.equal(
    mergeSays("none", one),
    "No checks ran, so nothing has tested it. rates-checker, an agent, approved it. Whether the work is right is for you to judge.",
  );
  assert.equal(saidYes("none", one), false);
  const two = approvalsOf([by("mara/rates", "Bot"), by("mara/tides", "Bot")]);
  assert.equal(
    mergeSays("passed", two),
    "Its checks passed. 2 agents approved it. Whether the work is right is for you to judge.",
  );
});

void test("the overlap a row already says is not listed again as a check, unless the rule asks for it", () => {
  const check = (name: string, login: string) => ({ name, creator: { login } });
  const note = check("overlaps", "githost[bot]");
  const theirs = check("overlaps", "mara/rates");
  const gate = check("gate", "mara/rates");
  assert.deepEqual(besideOverlaps([note, theirs, gate], []), [theirs, gate]);
  assert.deepEqual(besideOverlaps([note, gate], [{ context: "overlaps" }]), [
    note,
    gate,
  ]);
});
