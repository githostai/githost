// scripts/quoted.ts: the tests that quote words a change removes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { quotes, reworded } from "../../scripts/quoted.ts";

const change = reworded(
  [
    "--- a/apps/auth/src/runner/pick-refused.ts",
    "+++ b/apps/auth/src/runner/pick-refused.ts",
    '-    "There\'s no Claude credential for " + "this agent to run on: " +',
    '-    "It stays as it was. Add a computer" +',
    "-// a comment that went with it",
    '+    "It needs an Anthropic API key. Add a computer" +',
  ].join("\n"),
);
const chosen = (line: string): boolean => quotes(line, change);

void test("a test that quotes a sentence the change removed is chosen, as a string or a pattern", () => {
  assert.ok(chosen('expect(why).toContain("no Claude credential");'));
  assert.ok(chosen("assert.match(why, /no Claude credential/);"));
  // Split over two strings where it was written.
  assert.ok(chosen('toContain("credential for this agent to run on")'));
});

void test("words put back, comments, and names of one or two words choose nothing", () => {
  assert.ok(!chosen('toContain("Add a computer")'));
  assert.ok(!chosen('toContain("a comment that went with it")'));
  assert.ok(!chosen('toContain("Claude credential")'));
  assert.ok(!chosen('toContain("something else entirely here")'));
});
