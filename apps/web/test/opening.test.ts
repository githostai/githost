// A long text's first part, and what's said of the rest: nothing a reader needs may go missing unsaid.
import assert from "node:assert/strict";
import { test } from "node:test";
import { opening } from "../src/lib/opening.ts";

const words = (n: number): string => Array(n).fill("word").join(" ");

void test("a text that fits is whole", () => {
  assert.deepEqual(opening("Keep every rule."), {
    text: "Keep every rule.",
    left: 0,
  });
  assert.deepEqual(opening(""), { text: "", left: 0 });
});

void test("a longer one is cut between paragraphs, and the words past it are counted", () => {
  const text = `${words(14)}\n\n${words(3)}\n\n${words(10)}`;
  assert.deepEqual(opening(text, 100), {
    text: `${words(14)}\n\n${words(3)}`,
    left: 10,
  });
  // As a browser's box sends it.
  assert.equal(opening(text.replaceAll("\n", "\r\n"), 100).left, 10);
});

void test("a paragraph too long to give up is cut at a line, then a word, then anywhere", () => {
  assert.deepEqual(opening(`a\n\n${words(16)}\n${words(10)}`, 100), {
    text: `a\n\n${words(16)}`,
    left: 10,
  });
  assert.deepEqual(opening(words(30), 100), { text: words(20), left: 10 });
  assert.equal(opening("x".repeat(120), 100).text.length, 100);
});

void test("a block of code left open is closed", () => {
  const code = `Run this:\n\n\`\`\`sh\n${words(10)}\n${words(6)}\n${words(20)}\n\`\`\`\n`;
  const { text } = opening(code, 100);
  assert.ok(text.endsWith("\n```"), text);
  assert.equal(text.match(/```/g)?.length, 2);
});
