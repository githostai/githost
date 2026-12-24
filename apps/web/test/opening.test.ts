// lib/account/opening.ts: a comment's first words, cut where the feed cut them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { opening } from "../src/lib/account/opening.ts";

void test("a comment that was cut ends on a whole word, and never in half a link", () => {
  assert.equal(
    opening("**Price** still sorts it."),
    "**Price** still sorts it.",
  );
  assert.equal(opening("It works. I'm sorry t…"), "It works. I'm sorry…");
  assert.equal(
    opening("Done. [Try it on its branch](https://githost.ai/ada/sho…"),
    "Done. Try it on its branch…",
  );
  assert.equal(
    opening("See [the page](https://a.example) for m…"),
    "See [the page](https://a.example) for…",
  );
  assert.equal(opening("Supercalifragilistic…"), "Supercalifragilistic…");
});
