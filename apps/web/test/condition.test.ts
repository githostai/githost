import assert from "node:assert/strict";
import { test } from "node:test";
import { troubleWords } from "../src/lib/account/condition.ts";

void test("beside its name, an agent says what keeps it from working or hearing, and nothing while it's well", () => {
  const now = 10 * 60_000;
  const words = (
    state: Parameters<typeof troubleWords>[0]["state"],
    since: number | null = null,
    chosen = false,
  ) => troubleWords({ state, since, chosen }, now);
  assert.equal(
    words("unheard", 4 * 60_000),
    "Not getting messages for 6\u00a0minutes",
  );
  assert.equal(words("unheard"), "Not getting messages");
  assert.equal(words("exhausted", 1), "Out of budget");
  assert.equal(words("stopped", 1, true), "Stopped");
  assert.equal(words("stopped", 1), "Can't go on");
  for (const well of ["running", "asleep", "away", "starting", "none"] as const)
    assert.equal(words(well, 1), null);
});
