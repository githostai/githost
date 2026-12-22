import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lostWords, machineCrashOf } from "../src/machine-crash.ts";

void describe("a codespace that stopped with nobody asking", () => {
  void it("is when it stopped and when its files are from, and nothing else passes", () => {
    assert.deepEqual(machineCrashOf({ at: 9, savedAt: 7, more: 1 }), {
      at: 9,
      savedAt: 7,
    });
    assert.deepEqual(machineCrashOf({ at: 9, savedAt: null }), {
      at: 9,
      savedAt: null,
    });
    for (const not of [
      null,
      9,
      {},
      { at: 9 },
      { at: "9", savedAt: 7 },
      { at: 9, savedAt: -1 },
    ])
      assert.equal(machineCrashOf(not), undefined);
  });

  void it("says how much earlier its files are from", () => {
    assert.deepEqual([0, 29_000, 60_000, 105_000, 1_800_000].map(lostWords), [
      "less than a minute",
      "less than a minute",
      "a minute",
      "2 minutes",
      "30 minutes",
    ]);
  });
});
