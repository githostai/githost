// What a page says of the code of a project brought from GitHub (githost#1180).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  codeMissed,
  hereTitle,
  comingWords,
  hereWords,
  onlyThereWords,
  quietSince,
  saidNow,
  shareOf,
  submodulesLeft,
} from "../src/lib/repo/code-words.ts";

void test("a share only where GitHub said how much there is, and never all of it", () => {
  const of = (arrived: number, all: number) =>
    shareOf({ step: "fetching", objects: { arrived, of: all } });
  assert.equal(of(0, 48_210), 0);
  assert.equal(of(28_999, 48_210), 60);
  assert.equal(of(48_210, 48_210), 99);
  assert.equal(shareOf({ step: "fetching" }), undefined);
  assert.equal(of(0, 0), undefined);
  assert.equal(
    shareOf({ step: "checking", objects: { arrived: 5, of: 5 } }),
    99,
  );
});

void test("one that waits its turn says so", () => {
  assert.equal(comingWords(undefined, true).now, "Waiting for its turn");
});

void test("where nobody can say how far it is, it's on its way, and never quiet", () => {
  // What's kept is from when the fetch began, however long ago that was.
  const kept = {
    state: "coming",
    step: "asking",
    bytes: 0,
    heardAt: 5,
  } as const;
  assert.equal(saidNow(kept, undefined), undefined);
  assert.equal(saidNow(kept, kept), undefined);
  assert.equal(
    saidNow(kept, { ...kept, state: "here", heardAt: 9 }),
    undefined,
  );
  assert.equal(comingWords(undefined).now, "The code is on its way");
  assert.equal(quietSince(undefined, 9_000_000), undefined);
  const objects = { arrived: 6, of: 10 };
  const far = saidNow(kept, {
    ...kept,
    step: "fetching",
    objects,
    bytes: 7,
    heardAt: 9,
  });
  assert.deepEqual(far, { step: "fetching", objects, bytes: 7, heardAt: 9 });
  assert.equal(comingWords(far).now, "60% of the code has arrived");
});

void test("without a total it says only that it's arriving", () => {
  assert.equal(
    comingWords({ step: "fetching", bytes: 0 }).now,
    "The code is arriving",
  );
  assert.equal(
    comingWords({ step: "fetching", bytes: 0 }).more,
    "You can use it once all of it is here.",
  );
});

void test("silence is said, once its machine has said nothing for minutes", () => {
  const now = 10 * 60_000;
  assert.equal(quietSince({ heardAt: now - 60_000 }, now), undefined);
  assert.equal(quietSince({ heardAt: 0 }, now), 0);
});

void test("branches and tags, and no tags where there are none", () => {
  assert.equal(
    hereWords({ branches: 14, tags: 32 }),
    "14 branches and 32 tags",
  );
  assert.equal(hereWords({ branches: 1, tags: 0 }), "1 branch");
});

void test("none of something isn't the same as nobody having looked", () => {
  const here = { listedAt: 0, branches: 1, tags: 0 };
  assert.match(codeMissed(here)[0]?.what ?? "", /if it has any/);
  assert.equal(codeMissed(here)[0]?.isUnsure, true);
  assert.deepEqual(
    codeMissed({ ...here, largeFiles: { count: 0, bytes: 0 }, submodules: 0 }),
    [],
  );
  assert.deepEqual(
    codeMissed({
      ...here,
      largeFiles: { count: 214, bytes: 1_200_000_000 },
      submodules: 2,
    }).map((m) => m.what),
    ["214 files kept in Git LFS, 1.2 GB"],
  );
  assert.deepEqual(
    submodulesLeft({ submodules: 2 }).map((m) => m.what),
    ["2 folders that are other repositories"],
  );
  assert.deepEqual(codeMissed(undefined), []);
});

void test("names what this project has only on GitHub, and nothing it hasn't", () => {
  assert.deepEqual(onlyThereWords(undefined), []);
  assert.deepEqual(
    onlyThereWords({ wiki: false, discussions: false, protectedBranches: 0 }),
    [],
  );
  assert.deepEqual(
    onlyThereWords({ wiki: true, protectedBranches: 1 }).map((m) => m.what),
    ["Its wiki", "The rules on 1 protected branch"],
  );
});

void test("the page's heading never says all of it is here while some of its files aren't", () => {
  const files = (count: number) => ({ largeFiles: { count, bytes: 274_000 } });
  assert.equal(hereTitle(files(0), true), "The project is here");
  assert.equal(
    hereTitle(files(3), true),
    "The project is here, without 3 of its files",
  );
  assert.equal(
    hereTitle(files(1), false),
    "The code is here, without 1 of its files",
  );
  // Nobody could look: the line under it says so.
  assert.equal(hereTitle({}, true), "The project is here");
});
