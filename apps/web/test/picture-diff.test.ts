import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  pagesOf,
  picturesOf,
  svgOf,
  type Sides,
} from "../src/lib/picture-diff.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const sides: Sides = {
  before: { repo: "octo/cat", oid: A },
  after: { repo: "octo/cat", oid: B, pull: 7 },
};
const file = {
  path: "art/tide.png",
  from: undefined,
  status: "modified",
  omitted: "binary",
};
const before = `/octo/cat/raw?ref=${A}&path=art%2Ftide.png`;
const after = `/octo/cat/raw?ref=${B}&path=art%2Ftide.png&pull=7`;

void describe("the pictures a diff draws", () => {
  void test("one side for a picture added or removed, both for one that changed", () => {
    assert.deepEqual(picturesOf(file, sides), { before, after });
    assert.deepEqual(picturesOf({ ...file, status: "added" }, sides), {
      before: undefined,
      after,
    });
    for (const status of ["removed", "deleted"])
      assert.deepEqual(picturesOf({ ...file, status }, sides), {
        before,
        after: undefined,
      });
  });

  void test("a moved picture is read from where it was", () => {
    assert.deepEqual(
      picturesOf({ ...file, status: "renamed", from: "tide.PNG" }, sides),
      { before: `/octo/cat/raw?ref=${A}&path=tide.PNG`, after },
    );
  });

  void test("with nothing to compare with, what's there now", () => {
    assert.deepEqual(picturesOf(file, { ...sides, before: undefined }), {
      before: undefined,
      after,
    });
  });

  void test("a picture too large for the diff to read is still drawn", () => {
    assert.deepEqual(picturesOf({ ...file, omitted: "large" }, sides), {
      before,
      after,
    });
  });

  void test("nothing for other files, for an SVG, whose lines are its diff, or where the diff says why", () => {
    for (const path of ["tide.bin", "tide.svg", "png", ".png", "art/.png"])
      assert.equal(picturesOf({ ...file, path }, sides), undefined, path);
    for (const omitted of [undefined, null, "whitespace", "generated"])
      assert.equal(picturesOf({ ...file, omitted }, sides), undefined);
  });

  void test("an SVG's sides beside its lines, unless one is too large to have been read; no other file's", () => {
    const svg = { ...file, path: "art/tide.svg", omitted: undefined };
    assert.deepEqual(svgOf(svg, sides), {
      before: before.replace(".png", ".svg"),
      after: after.replace(".png", ".svg"),
    });
    assert.equal(svgOf({ ...svg, omitted: "large" }, sides), undefined);
    assert.equal(svgOf({ ...file, omitted: undefined }, sides), undefined);
  });

  void test("a web page's own page on each side, and a commit only in a pull request's fork through it (githost#1054)", () => {
    const page = { ...file, path: "boats/names.html", omitted: undefined };
    const at = (oid: string) =>
      `/octo/cat/blob?ref=${oid}&path=boats%2Fnames.html`;
    const { oid } = sides.after;
    const here = { ...sides, after: { repo: "octo/cat", oid } };
    assert.deepEqual(pagesOf(page, here), { before: at(A), after: at(oid) });
    assert.deepEqual(pagesOf({ ...page, status: "added" }, here), {
      before: undefined,
      after: at(oid),
    });
    // An open pull request's page is its newest version, by its own name.
    const open = { ...here, after: { ...here.after, newestOf: 7 } };
    assert.deepEqual(pagesOf(page, open), {
      before: at(A),
      after: at("refs%2Fpull%2F7%2Fhead"),
    });
    // These sides are a fork's pull request's.
    assert.deepEqual(pagesOf(page, sides), {
      before: at(A),
      after: `${at(sides.after.oid).replace("/blob?", "/open?")}&pull=${String(sides.after.pull)}`,
    });
    assert.equal(pagesOf(file, here), undefined);
  });
});
