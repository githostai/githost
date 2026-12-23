// @githost/repo/pulls-base-differs: what a reviewer is told merging a pull request does now that it didn't on the base
// they read it on, on its page, in the comparison and in a refused approval.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as BaseDiffers from "@githost/repo/pulls-base-differs";

const at = { onto: "main", sameCommits: true };
const since = { carried: true, fromStart: false, why: null };
const files = (...paths: string[]) => ({
  since,
  files: paths.map((path) => ({ path, status: "added" })),
  totalFiles: paths.length,
});

void test("it names the files, and says what merging does to them only where that's known", () => {
  const say = (compared: BaseDiffers.Compared, sameCommits = true): string =>
    BaseDiffers.differs(compared, { ...at, sameCommits }).text;
  assert.equal(
    say(files("low.txt")),
    "Nothing was pushed since, but merging it now also adds low.txt.",
  );
  assert.equal(
    say(files("a", "b", "c"), false),
    "Merging it now also adds a, b and c.",
  );
  assert.equal(
    say(files("a", "b", "c", "d", "e")),
    "Nothing was pushed since, but merging it now also adds 5 files: a, b, c and 2 more.",
  );
  const [added = { path: "", status: "" }] = files("a").files;
  // A file that's deleted may only be one that merging no longer adds.
  assert.equal(
    say({
      since,
      files: [added, { path: "b", status: "deleted" }],
      totalFiles: 2,
    }),
    "Nothing was pushed since, but merging it now comes out differently in a and b.",
  );
  // What's added isn't known of the files that weren't sent.
  assert.equal(
    say({ ...files("a"), totalFiles: 3000, totalFilesCapped: true }, false),
    "Merging it now comes out differently in 3,000 or more files: a and 2,999 more.",
  );
});

void test("nothing different is said only where both were compared", () => {
  assert.match(
    BaseDiffers.differs(files(), at).text,
    /^Nothing was pushed since, and merging it does just what it did before\.$/,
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
    /comes out differently in a\. It conflicts with main, so some of that may be there already\.$/,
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
