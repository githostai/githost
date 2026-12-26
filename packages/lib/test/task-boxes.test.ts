// lib/task-boxes.ts: the box that was pressed is the one that's ticked, whatever happened to the text meanwhile.
import assert from "node:assert/strict";
import { test } from "node:test";
import { leftOutOf } from "../src/left-out.ts";
import { boxLines, boxOn, onlyTicked, withTick } from "../src/task-boxes.ts";

void test("a box is one in a list, a list's list or a quote", () => {
  const paint = { text: "Paint it", done: false };
  for (const line of [
    "- [ ] Paint it",
    "  * [ ]  Paint it  \r",
    "\t12. [ ] Paint it",
    "> - [ ] Paint it",
    "- 1) [ ] Paint it",
  ])
    assert.deepEqual(boxOn(line), paint, line);
  assert.deepEqual(boxOn("+ [X] Paint it"), { ...paint, done: true });
  for (const line of [
    "[ ] Paint it",
    "- [ ]",
    "- [ ]  ",
    "- [y] No",
    "",
    undefined,
  ])
    assert.equal(boxOn(line), undefined, line);
});

void test("the one on its line is ticked, though another says the same, and nothing else changes", () => {
  const body = "## Bow\r\n- [ ] Paint it\r\n\r\n## Stern\r\n- [ ] Paint it\r\n";
  const box = { line: 4, text: "Paint it" };
  const ticked = withTick(body, box, true) ?? "";
  assert.equal(
    ticked,
    "## Bow\r\n- [ ] Paint it\r\n\r\n## Stern\r\n- [x] Paint it\r\n",
  );
  assert.equal(withTick(ticked, box, true), ticked);
  assert.equal(withTick(ticked, box, false), body);
});

void test("moved by somebody's edit it's found by its words, and never guessed", () => {
  const box = { line: 0, text: "Paint it" };
  assert.equal(
    withTick("New first line.\n\n- [ ] Paint it", box, true),
    "New first line.\n\n- [x] Paint it",
  );
  assert.equal(withTick("- [ ] Paint it red", box, true), undefined);
  assert.equal(
    withTick("Two.\n- [ ] Paint it\n- [ ] Paint it", box, true),
    undefined,
  );
});

void test("gone from the list, it isn't ticked in code or a comment that says the same", () => {
  const box = { line: 0, text: "Paint it" };
  for (const body of [
    "Like this:\n```md\n- [ ] Paint it\n```",
    "Two.\n<!--\n- [ ] Paint it\n-->",
  ])
    assert.equal(withTick(body, box, true), undefined);
});

void test("a box whose words have brackets keeps them", () => {
  assert.equal(
    withTick(
      "- [ ] Fill in [ ] and [x]",
      { line: 0, text: "Fill in [ ] and [x]" },
      true,
    ),
    "- [x] Fill in [ ] and [x]",
  );
});

void test("the lines are read off the HTML, which then doesn't have them", () => {
  const html = '<p>a</p><!--githost:left-out ["b"]--><!--githost:boxes 2,14-->';
  assert.deepEqual(boxLines(html), [2, 14]);
  assert.deepEqual(leftOutOf(html), { html: "<p>a</p>", words: ["b"] });
  assert.equal(boxLines("<p>a</p>"), undefined);
  // Cut where it suggests a change, each part counts its lines from its own start.
  assert.equal(
    boxLines(
      "<!--githost:boxes 2--><!--githost:suggestion--><!--githost:boxes 0-->",
    ),
    undefined,
  );
});

void test("a long line anybody may write takes no time to speak of", () => {
  const wide = " ".repeat(60_000);
  const body = [
    `- ${wide}[ ] a`,
    `- [ ] a${wide}b`,
    `${"> ".repeat(30_000)}a`,
    `${"- ".repeat(30_000)}a`,
    ...Array.from({ length: 2_000 }, (_, i) => `- [ ] ${String(i)}`),
  ].join("\n");
  const from = performance.now();
  assert.equal(withTick(body, { line: 0, text: "none" }, true), undefined);
  assert.ok(performance.now() - from < 1_000);
});

void test("a text that differs only in its ticks isn't one whose words changed", () => {
  const was = "Before:\n\n- [ ] Paint it\n- [x] Sand it\n";
  assert.ok(onlyTicked(was, was));
  assert.ok(onlyTicked(was, "Before:\n\n- [X] Paint it\n- [ ] Sand it\n"));
  for (const now of [
    "Before:\n\n- [x] Paint it red\n- [x] Sand it\n",
    "Before:\n\n- [x] Paint it\n- [x] Sand it\n- [ ] Oil it\n",
    "After:\n\n- [ ] Paint it\n- [x] Sand it\n",
    "",
  ])
    assert.ok(!onlyTicked(was, now), now);
  // As a form sends it, and an agent sends it back.
  assert.ok(
    onlyTicked("Do:\r\n\r\n- [ ] a\r\n- [ ] b\r\n", "Do:\n\n- [x] a\n- [ ] b"),
  );
  // Brackets in a sentence are its words.
  assert.ok(!onlyTicked("Mark it [ ] here", "Mark it [x] here"));
});
