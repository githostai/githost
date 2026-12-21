// lib/account/not-pushed.ts: what an agent hasn't pushed, in one sentence, files counted and as of when.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  notPushedOf,
  notPushedText,
  notPushedWords,
  type NotPushedFacts,
} from "../src/lib/account/not-pushed.ts";

const say = (f: Partial<NotPushedFacts>): string =>
  notPushedText(
    notPushedWords({
      files: 4,
      unsure: false,
      at: null,
      where: { kind: "computer" },
      ...f,
    }),
    () => "an hour ago",
  );

void test("on its computer now: files counted, never lines", () => {
  assert.equal(say({}), "4 files on its computer aren't pushed.");
  assert.equal(say({ files: 1 }), "1 file on its computer isn't pushed.");
  assert.equal(
    say({ files: 1200 }),
    "1,200 files on its computer aren't pushed.",
  );
  assert.equal(
    say({ unsure: true }),
    "Up to 4 files on its computer aren't pushed.",
  );
  assert.equal(say({ files: 0 }), "Everything it changed is pushed.");
});

void test("as of when the runner last looked", () => {
  assert.equal(
    say({ at: 1 }),
    "As of an hour ago, 4 files on its computer weren't pushed.",
  );
  assert.equal(
    say({ at: 1, files: 0 }),
    "As of an hour ago, everything it changed was pushed.",
  );
  assert.equal(
    say({ at: 1, where: { kind: "gone" } }),
    "As of an hour ago, 4 files on its computer weren't pushed, and its computer hasn't come back since.",
  );
});

void test("ended: kept on a branch of their own, or only on that computer", () => {
  const ref = "refs/archive/ended/almanac/2026-12-20T10-00";
  assert.equal(
    say({ at: 1, where: { kind: "saved", ref } }),
    `When it ended an hour ago, 4 files weren't pushed. githost kept them on ${ref}.`,
  );
  assert.equal(
    say({ files: 1, where: { kind: "saved", ref } }),
    `When it ended, 1 file wasn't pushed. githost kept it on ${ref}.`,
  );
  assert.equal(
    say({ at: 1, where: { kind: "only-there" } }),
    "When it ended an hour ago, 4 files weren't pushed, and keeping them was refused: they're only on its computer.",
  );
  assert.equal(
    say({ files: 0, where: { kind: "only-there" } }),
    "When it ended, everything it changed was pushed.",
  );
  // The moment and the branch come as their own parts, for a page to write as <Time> and code.
  assert.deepEqual(
    notPushedWords({
      files: 2,
      unsure: false,
      at: 5,
      where: { kind: "saved", ref },
    }),
    [
      "When it ended ",
      { at: 5 },
      ", ",
      "2 files weren't pushed. githost kept them on ",
      { ref },
      ".",
    ],
  );
});

void test("every clone as one count, names from the agent's folder, and a cut list said", () => {
  const all = notPushedOf([
    {
      path: "githost",
      total: 3,
      unsure: false,
      files: [{ path: "a.ts" }, { path: "b.ts" }],
    },
    { path: "", total: 1, unsure: true, files: [{ path: "README.md" }] },
  ]);
  assert.deepEqual(all, {
    files: 4,
    unsure: true,
    names: ["githost/a.ts", "githost/b.ts", "README.md"],
    cut: true,
  });
});
