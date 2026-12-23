import assert from "node:assert/strict";
import { test } from "node:test";
import { standing } from "./passed.ts";

const ran = (command: string, conclusion: string, url: string) => ({
  command,
  conclusion,
  url,
});

void test("a suite that failed and then passed has passed, and its failure is still named", () => {
  assert.deepEqual(
    standing(
      ["api/1"],
      [ran("api/1", "success", "b"), ran("api/1", "failure", "a")],
    ),
    [{ command: "api/1", state: "passed", failures: ["a"] }],
  );
});

void test("one that's running isn't failed yet, one cancelled isn't passed, and one nobody ran is missing", () => {
  assert.deepEqual(
    standing(
      ["api/1", "api/2", "api/3"],
      [
        ran("api/1", "failure", "a"),
        ran("api/1", "", "b"),
        ran("api/2", "cancelled", "c"),
      ],
    ).map((s) => s.state),
    ["running", "failed", "not run"],
  );
});
