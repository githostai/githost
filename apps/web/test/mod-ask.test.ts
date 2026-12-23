import assert from "node:assert/strict";
import { test } from "node:test";
import { ASKED_MOST, askForMod } from "../src/lib/repo/mod-ask.ts";

const read = (words: string): URLSearchParams =>
  new URL(
    askForMod("mona/kiosk", words, "mona/helper", "https://githost.ai"),
    "https://githost.ai",
  ).searchParams;

void test("what's said becomes an issue for that agent, with the guide", () => {
  const q = read("  When a bug has no steps, ask for them.\nOnly once.  ");
  assert.equal(q.get("title"), "When a bug has no steps, ask for them");
  assert.equal(q.get("assignees"), "mona/helper");
  const body = q.get("body") ?? "";
  assert.ok(
    body.startsWith("When a bug has no steps, ask for them.\nOnly once.\n\n"),
  );
  assert.ok(body.includes("one new file in .githost/mods/"));
  assert.ok(body.includes("https://githost.ai/docs/using/mods"));
});

void test("a long first line is cut at a word, and what's said at its limit", () => {
  const q = read("tide ".repeat(400));
  assert.match(q.get("title") ?? "", /^(tide )+tide…$/);
  assert.ok((q.get("title") ?? "").length <= 81);
  assert.ok((q.get("body") ?? "").length < ASKED_MOST + 400);
});
