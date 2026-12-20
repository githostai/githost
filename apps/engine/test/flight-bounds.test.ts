// The flight follow's fixed bounds (flight-bounds.ts): comfortably inside both platform limits.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FOLLOW_INVOCATIONS,
  FOLLOW_SUBREQUESTS,
  INVOCATIONS_MAX,
} from "../src/flight-bounds.ts";

void describe("flight bounds", () => {
  void it("starts at most two thirds of the platform's Worker invocations, even counting a DO call as one", () => {
    assert.equal(FOLLOW_INVOCATIONS, 20);
    assert.ok(FOLLOW_INVOCATIONS <= (INVOCATIONS_MAX * 2) / 3);
  });

  void it("makes a fixed, small number of subrequests, whatever the pack", () => {
    assert.equal(FOLLOW_SUBREQUESTS, 58);
  });
});
