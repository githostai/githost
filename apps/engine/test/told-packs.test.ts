import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ToldPacks } from "../src/told-packs.ts";

void describe("the replaced packs an engine is told to forget", () => {
  void it("tells it of each once, however many calls name it", () => {
    const told = new ToldPacks();
    assert.deepEqual(told.untold(1, ["a", "b"], ["live"]), ["a", "b"]);
    told.tell(1, ["a", "b"]);
    assert.deepEqual(told.untold(1, ["a", "b"], ["live"]), []);
    assert.deepEqual(told.untold(1, ["a", "b", "c"], ["live"]), ["c"]);
  });

  void it("tells a Container that has started since of all of them", () => {
    const told = new ToldPacks();
    told.tell(1, ["a"]);
    assert.deepEqual(told.untold(2, ["a"], []), ["a"]);
  });

  void it("tells it again of one that was put back and then replaced again", () => {
    const told = new ToldPacks();
    told.tell(1, ["a", "b"]);
    assert.deepEqual(told.untold(1, ["b"], ["a"]), []);
    assert.deepEqual(told.untold(1, ["a", "b"], []), ["a"]);
  });
});
