// lib/left-out.ts: what the engine says a rendered text leaves out is read, and taken off its HTML.
import assert from "node:assert/strict";
import { test } from "node:test";
import { leftOutOf } from "../src/left-out.ts";

void test("the words come back as they were written, and the HTML without them", () => {
  assert.deepEqual(
    leftOutOf(
      '<p>a</p>\n<!--githost:left-out ["say \\u003cb\\u003e \\u002d\\u002d","two\\nlines"]--><!--githost:suggestion--><p>b</p><!--githost:left-out ["x"]-->',
    ),
    {
      html: "<p>a</p>\n<!--githost:suggestion--><p>b</p>",
      words: ["say <b> --", "two\nlines", "x"],
    },
  );
});

void test("a file that leaves nothing out says so, and HTML with no word of it is as it was", () => {
  assert.deepEqual(leftOutOf("<p>a</p><!--githost:left-out []-->"), {
    html: "<p>a</p>",
    words: [],
  });
  assert.deepEqual(leftOutOf("<p>a</p>"), { html: "<p>a</p>", words: [] });
});
