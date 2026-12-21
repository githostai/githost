import assert from "node:assert/strict";
import { test } from "node:test";
import { asWritten } from "../src/lib/as-written.ts";

void test("what somebody pasted shows as they wrote it, without Claude Code's wrapper", () => {
  assert.equal(
    asWritten(
      '\n\n<pasted_content id="4e4c">\nRun it slowly.\n</pasted_content id="4e4c">\n',
    ),
    "Run it slowly.",
  );
  assert.equal(
    asWritten(
      'Look:\n<pasted_content id="a">\nline\n</pasted_content id="a">\nThanks.',
    ),
    "Look:\nline\nThanks.",
  );
});

void test("anything else is left as written, tags of its own included", () => {
  assert.equal(asWritten("Is <b> a tag?"), "Is <b> a tag?");
  assert.equal(asWritten("  spaced  "), "spaced");
});
