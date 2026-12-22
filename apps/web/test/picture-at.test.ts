import assert from "node:assert/strict";
import { test } from "node:test";
import { pictureAt } from "../src/lib/workspace/picture-at.ts";

void test("a picture in a Markdown file is the file it names, from where that file is", () => {
  assert.equal(pictureAt("shop/README.md", "docs/a.png"), "shop/docs/a.png");
  assert.equal(pictureAt("shop/docs/x.md", "../a.png"), "shop/a.png");
  assert.equal(pictureAt("README.md", "./a%20b.png?raw=1#x"), "a b.png");
});

void test("one that isn't a file beside it is none", () => {
  for (const src of [
    "",
    "https://x.example/a.png",
    "//x.example/a.png",
    "/a.png",
    "javascript:alert(1)",
    "../../a.png",
    "%zz.png",
    "?a",
  ])
    assert.equal(pictureAt("shop/README.md", src), null, src);
});
