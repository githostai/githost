import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { browserCheckChange } from "./scripted.ts";

void describe("browserCheckChange", () => {
  void it("leaves a check that's off", () =>
    assert.equal(browserCheckChange("off"), null));
  void it("turns one that's on off", () =>
    assert.equal(browserCheckChange("on"), "off"));
  void it("turns off a value it doesn't know", () =>
    assert.equal(browserCheckChange(undefined), "off"));
});
