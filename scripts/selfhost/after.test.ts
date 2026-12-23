import assert from "node:assert/strict";
import { test } from "node:test";
import { alike } from "./after.ts";

void test("errors that differ only by an id or a number are one line, the most frequent first", () => {
  const line = (timestamp: number, error: string) => ({
    timestamp,
    $metadata: { error },
  });
  assert.deepEqual(
    alike([
      line(30, "repo 12: not found\n    at a (b.js:1:2)\n    at c"),
      line(10, "Network connection lost."),
      line(20, "repo 7: not found\n    at a (b.js:3:4)\n    at d"),
    ]),
    [
      {
        text: "repo #: not found at a (b.js:#:#)",
        count: 2,
        first: 20,
        last: 30,
      },
      { text: "Network connection lost.", count: 1, first: 10, last: 10 },
    ],
  );
});

void test("a line with no words is still counted", () => {
  assert.equal(alike([{ timestamp: 1 }])[0]?.count, 1);
});
