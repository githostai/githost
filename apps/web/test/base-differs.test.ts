// @githost/repo/pulls-base-differs: what a reviewer is told merging a pull request does now that it didn't on the base
// they read it on, on its page, in the comparison and in a refused approval.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as BaseDiffers from "@githost/repo/pulls-base-differs";

const at = { onto: "main", sameCommits: true };
const since = { carried: true, fromStart: false, why: null };
const files = (...paths: string[]) => ({
  since,
  files: paths.map((path) => ({ path })),
  totalFiles: paths.length,
});

void test("it names the files merging changes differently, and counts the rest", () => {
  assert.deepEqual(BaseDiffers.differs(files("low.txt"), at), {
    text: "Its commits are the same, but merging it now does something else in 1 file: low.txt.",
    whole: false,
  });
  assert.equal(
    BaseDiffers.differs(files("a", "b", "c", "d", "e", "f"), {
      ...at,
      sameCommits: false,
    }).text,
    "Merging it now does something else in 6 files: a, b, c, d, e, and 1 more.",
  );
  assert.match(
    BaseDiffers.differs({ ...files("a"), totalFilesCapped: true }, at).text,
    /in 1 or more files: a\.$/,
  );
});

void test("nothing different is said only where both were compared", () => {
  assert.match(
    BaseDiffers.differs(files(), at).text,
    /merging it changes exactly what it did before\.$/,
  );
  // A list with files left out, or none at all, is never "the same".
  for (const compared of [
    { ...files(), files: null },
    { ...files(), since: null },
    { ...files(), since: { ...since, carried: false, why: "large" as const } },
  ]) {
    const said = BaseDiffers.differs(compared, at);
    assert.match(said.text, /^githost can't tell what merging it does/);
    assert.equal(said.whole, true);
  }
});

void test("a conflict with today's base is said, whether or not it could be compared", () => {
  assert.match(
    BaseDiffers.differs(
      { ...files("a"), since: { ...since, fromStart: true } },
      at,
    ).text,
    /It conflicts with main, so some of that may be there already\.$/,
  );
  assert.match(
    BaseDiffers.differs(
      {
        ...files(),
        files: null,
        since: { ...since, carried: false, why: "conflict" },
      },
      at,
    ).text,
    /because it conflicts with main\.$/,
  );
});
