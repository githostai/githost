// lib/picture-size.ts: how large a picture shows before it's pressed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { shownSize } from "../src/lib/picture-size.ts";

void test("whole and small, never larger than it is, and only the top of one too long for its width", () => {
  assert.deepEqual(shownSize({ width: 390, height: 844 }, 160), {
    width: 74,
    height: 160,
    ratio: "390 / 844",
    top: false,
  });
  // Wide: twice as wide as it may be high.
  assert.deepEqual(shownSize({ width: 3200, height: 400 }, 160), {
    width: 320,
    height: 40,
    ratio: "3200 / 400",
    top: false,
  });
  assert.equal(shownSize({ width: 20, height: 10 }, 160).width, 20);
  assert.deepEqual(shownSize({ width: 400, height: 9000 }, 160), {
    width: 64,
    height: 160,
    ratio: "400 / 1000",
    top: true,
  });
  assert.equal(shownSize(null, 160).height, 160);
});
