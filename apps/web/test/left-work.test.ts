import assert from "node:assert/strict";
import { test } from "node:test";
import { leftWorkOf, leftWorkWords } from "../src/lib/account/left-work.ts";

const kept = (
  result: "nothing" | "skipped" | "failed" | null,
  repo = "atlas",
) => ({
  repo,
  ref: result === null ? "ended/ada/scribe/atlas" : null,
  sha: null,
  result,
  notes: [],
});
const said = (
  work: "saved" | "later" | "left" | "none" | "gone" | null,
  results: readonly ReturnType<typeof kept>[] | null,
  on: string | null = "harbor",
  place: string | null = null,
) =>
  leftWorkWords(
    leftWorkOf({
      id: "s1",
      runner: "r1",
      place,
      retiredWork: work,
      kept: results,
    }),
    on,
  );

void test("work a retire or a stop couldn't save is never said to be saved, and says where it is", () => {
  assert.deepEqual(said(null, [kept("failed"), kept(null)]), {
    line: "What it hadn't pushed couldn't be saved to githost. It's only in its folder on harbor.",
    more: "See what, and why",
    warn: true,
  });
  assert.equal(
    said(null, [kept("failed")], null)?.line,
    "What it hadn't pushed couldn't be saved to githost. It's only in its folder where it ran.",
  );
  assert.equal(
    said(null, [kept("failed")], null, "githost")?.line,
    "What it hadn't pushed couldn't be saved to githost. It's only in its folder on githost's own machine.",
  );
  assert.equal(
    said(null, [kept("failed"), kept("failed", "/")])?.line,
    "What it hadn't pushed couldn't be saved, and may be lost.",
  );
});

void test("a retired agent's work in a codespace: waiting for its next start, tried again, staying there, or gone", () => {
  assert.deepEqual(said("later", null), {
    line: "What it hadn't pushed is saved when harbor next starts.",
    more: null,
    warn: false,
  });
  assert.equal(
    said("later", [kept("failed")])?.line,
    "What it hadn't pushed couldn't be saved yet. It's in its folder on harbor, and githost tries again.",
  );
  assert.equal(
    said("left", [kept("skipped")])?.line,
    "What it hadn't pushed couldn't be saved to githost. It's only in its folder on harbor.",
  );
  assert.equal(
    said("gone", null)?.line,
    "harbor was deleted before what it hadn't pushed was saved.",
  );
  assert.equal(
    said("none", null)?.line,
    "Its folder was gone before what it hadn't pushed could be saved.",
  );
});

void test("saved says where; a clone githost never had, or nothing left, says nothing", () => {
  assert.deepEqual(said("saved", [kept(null)]), {
    line: "What it hadn't pushed is saved.",
    more: "See where",
    warn: false,
  });
  assert.equal(said(null, [kept("skipped"), kept("nothing")]), null);
  assert.equal(said("saved", [kept("nothing")]), null);
  assert.equal(said(null, null), null);
});
