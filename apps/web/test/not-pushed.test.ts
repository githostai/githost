// lib/account/not-pushed.ts: what an agent hasn't pushed, in one sentence, files counted and as of when.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  notPushedOf,
  notPushedText,
  notPushedWhere,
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
    say({ at: 1, where: { kind: "saved", ref, leftOut: 0 } }),
    `When it ended an hour ago, 4 files weren't pushed. githost kept them on ${ref}.`,
  );
  assert.equal(
    say({ files: 1, where: { kind: "saved", ref, leftOut: 0 } }),
    `When it ended, 1 file wasn't pushed. githost kept it on ${ref}.`,
  );
  assert.equal(
    say({
      at: 1,
      where: {
        kind: "only-there",
        githosts: false,
        waits: false,
        keyed: false,
      },
    }),
    "When it ended an hour ago, 4 files weren't pushed, and keeping them was refused: they're only on its computer.",
  );
  // githost's own machine is gone by then.
  assert.equal(
    say({
      where: { kind: "only-there", githosts: true, waits: false, keyed: false },
    }),
    "When it ended, 4 files weren't pushed, and couldn't be saved to githost.",
  );
  // Unless it can start there again: its folder is kept for that. And why, where a key was in it (githost#902).
  assert.equal(
    say({
      files: 1,
      where: { kind: "only-there", githosts: true, waits: true, keyed: true },
    }),
    "When it ended, 1 file wasn't pushed, and couldn't be saved to githost, because something there looks like a key or a secret. It's still in its folder on githost's own machine, for when it starts there again.",
  );
  assert.equal(
    say({
      files: 0,
      where: {
        kind: "only-there",
        githosts: false,
        waits: false,
        keyed: false,
      },
    }),
    "When it ended, everything it changed was pushed.",
  );
  // The moment and the branch come as their own parts, for a page to write as <Time> and code.
  assert.deepEqual(
    notPushedWords({
      files: 2,
      unsure: false,
      at: 5,
      where: { kind: "saved", ref, leftOut: 0 },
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

void test("where they are: its computer, the one branch they were kept on, or only there", () => {
  const kept = (ref: string, leftOut = 0) => ({
    ref,
    result: null,
    leftOut,
    notes: [],
  });
  const nothing = {
    ref: null,
    result: "nothing" as const,
    leftOut: 0,
    notes: [],
  };
  // Live, what an earlier stop kept says nothing of what's there now.
  assert.deepEqual(notPushedWhere(true, [kept("a")]), { kind: "computer" });
  assert.deepEqual(notPushedWhere(false, null), { kind: "computer" });
  assert.deepEqual(notPushedWhere(false, [kept("a"), nothing]), {
    kind: "saved",
    ref: "a",
    leftOut: 0,
  });
  assert.deepEqual(
    notPushedWhere(false, [
      kept("a"),
      { ref: "b", result: "failed", leftOut: 0, notes: [] },
    ]),
    { kind: "only-there", githosts: false, waits: false, keyed: false },
  );
  // All pushed by the end, or on branches the page lists one by one: the sentence would add nothing true.
  assert.equal(notPushedWhere(false, [nothing]), null);
  assert.equal(notPushedWhere(false, [kept("a"), kept("b")]), null);
  // Files too large to save are said, whether or not anything else was (githost#237).
  assert.deepEqual(notPushedWhere(false, [kept("a", 1), nothing]), {
    kind: "saved",
    ref: "a",
    leftOut: 1,
  });
  assert.deepEqual(notPushedWhere(false, [{ ...nothing, leftOut: 1 }]), {
    kind: "left-out",
  });
});

// The runner may not have counted one it couldn't read, so "2 files, except 1" would have one of the two not saved.
void test("ended with files that couldn't be saved: never said to be kept, nor on a computer that's gone (githost#237, githost#985)", () => {
  assert.equal(
    say({ files: 2, where: { kind: "saved", ref: "ended/a", leftOut: 1 } }),
    "When it ended, 2 files weren't pushed. githost kept what it could on ended/a.",
  );
  assert.equal(
    say({ files: 1, where: { kind: "left-out" } }),
    "When it ended, 1 file wasn't pushed, and couldn't be saved.",
  );
});

void test("ended asleep on githost's own machine: they're in its folder, which it goes on in (githost#1042)", () => {
  assert.deepEqual(notPushedWhere(false, null, true, true), { kind: "folder" });
  // Live, on somebody's own computer, or no longer the agent's to go on from.
  assert.deepEqual(notPushedWhere(true, null, true, true), {
    kind: "computer",
  });
  assert.deepEqual(notPushedWhere(false, null, false, true), {
    kind: "computer",
  });
  assert.deepEqual(notPushedWhere(false, null, true, false), {
    kind: "computer",
  });
  assert.equal(
    say({ files: 2, at: 1, where: { kind: "folder" } }),
    "As of an hour ago, 2 files weren't pushed. They're still in its folder on githost's own machine, for when it starts there again. If it's retired, they're saved to githost.",
  );
  assert.equal(
    say({ files: 1, at: 1, where: { kind: "folder" } }),
    "As of an hour ago, 1 file wasn't pushed. It's still in its folder on githost's own machine, for when it starts there again. If it's retired, that's saved to githost.",
  );
});
