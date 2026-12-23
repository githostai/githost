// Whether a session's page says what it used (lib/session-words.ts usedTokens, githost#915).
import assert from "node:assert/strict";
import { test } from "node:test";
import { usedTokens } from "../src/lib/session-words.ts";

void test("a session whose only turn Claude refused has used nothing", () => {
  const m = { uncached: 0, cached: 0, output: 0 };
  assert.equal(usedTokens(null), false);
  assert.equal(usedTokens({ models: [] }), false);
  assert.equal(usedTokens({ models: [m] }), false);
  assert.equal(usedTokens({ models: [m, { ...m, cached: 12 }] }), true);
});
