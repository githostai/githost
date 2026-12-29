// Which of a person's computers Home speaks of (src/lib/home/behind.ts): only those a week or less out of sight, with
// a githost-runner older than one nobody should stay behind.
import assert from "node:assert/strict";
import { test } from "node:test";
import { behindNames, behindOf } from "../src/lib/home/behind.ts";

const NOW = Date.UTC(2027, 0, 10);
const DAY = 86_400_000;
const NEWEST = {
  version: "0.9.13",
  mends: { version: "0.9.12", why: "What agents gain." },
  needed: { version: "0.9.11", why: "Why nobody should wait." },
};
const computer = (
  name: string,
  runnerInstalledVersion: string | null,
  over: {
    online?: boolean;
    lastUsedAt?: number | null;
    kind?: "local" | "codespace";
  } = {},
) => ({
  id: name,
  name,
  kind: "local" as const,
  online: true,
  lastUsedAt: null,
  runnerInstalledVersion,
  ...over,
});
const named = (...computers: readonly ReturnType<typeof computer>[]) =>
  behindOf(computers, NEWEST, NOW)?.computers.map((c) => c.name) ?? [];

void test("Home speaks of a computer older than a version nobody should stay behind, and of no other", () => {
  assert.deepEqual(
    named(
      computer("old", "0.9.10"),
      computer("has-it", "0.9.11"),
      computer("newest", "0.9.13"),
      computer("own-build", "0.9.1-dev"),
      computer("unsaid", null),
      computer("codespace", "0.9.10", { kind: "codespace" }),
    ),
    ["old"],
  );
  assert.equal(
    behindOf([computer("old", "0.9.10")], NEWEST, NOW)?.why,
    "Why nobody should wait.",
  );
  assert.equal(
    behindOf([computer("old", "0.9.10")], { ...NEWEST, needed: null }, NOW),
    null,
  );
  assert.equal(behindOf([computer("old", "0.9.10")], null, NOW), null);
});

void test("one that has been off for a week isn't spoken of", () => {
  const off = (days: number) =>
    computer("laptop", "0.9.10", {
      online: false,
      lastUsedAt: NOW - days * DAY,
    });
  assert.deepEqual(named(off(6)), ["laptop"]);
  assert.deepEqual(named(off(8)), []);
});

void test("several are named in one line", () => {
  const say = (...names: readonly string[]) =>
    behindNames({
      computers: names.map((name) => ({ id: name, name })),
      why: "",
    });
  assert.equal(say("laptop"), "laptop");
  assert.equal(say("laptop", "studio"), "laptop and studio");
  assert.equal(say("a", "b", "c", "d"), "a, b and 2 more");
});
