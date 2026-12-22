import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  choiceBeyond,
  effortWithin,
  meetEffort,
  meetModels,
} from "../src/start-limits.ts";

void describe("two limits met", () => {
  void it("narrows: what both allow, null taking the other side's", () => {
    assert.deepEqual(meetModels(null, ["a"]), ["a"]);
    assert.deepEqual(meetModels(undefined, undefined), null);
    assert.deepEqual(meetModels(["a", "b"], ["b", "c"]), ["b"]);
    assert.deepEqual(meetModels(["a"], ["c"]), []);
    assert.equal(meetEffort(null, "low"), "low");
    assert.equal(meetEffort("max", "medium"), "medium");
    assert.equal(meetEffort(undefined, null), null);
  });

  void it("puts an effort within another, and one no harness names within none", () => {
    assert.equal(effortWithin("low", "high"), true);
    assert.equal(effortWithin("high", "high"), true);
    assert.equal(effortWithin("max", "high"), false);
    assert.equal(effortWithin("hihg", "max"), false);
  });
});

void describe("choiceBeyond", () => {
  const limits = { models: ["claude-sonnet-5-5"], effort: "high" };
  void it("names what a start goes past, and lets nothing named through", () => {
    assert.deepEqual(
      choiceBeyond(limits, { model: "claude-sonnet-5-5", effort: "high" }),
      [],
    );
    assert.deepEqual(choiceBeyond(limits, { model: null, effort: null }), []);
    assert.deepEqual(choiceBeyond(limits, { model: "sonnet", effort: "max" }), [
      "model: sonnet (yours: Sonnet 5.5 (claude-sonnet-5-5))",
      "effort: max (yours: up to high)",
    ]);
    assert.deepEqual(choiceBeyond(limits, { model: null, effort: "hihg" }), [
      "effort: hihg (yours: up to high)",
    ]);
    assert.deepEqual(
      choiceBeyond({ models: [], effort: null }, { model: "x", effort: "max" }),
      ["model: x (yours: none)"],
    );
  });
  void it("is any where the limit is left out", () => {
    assert.deepEqual(choiceBeyond({}, { model: "x", effort: "hihg" }), []);
  });
});

void describe("meetEffort with a level that isn't one", () => {
  void it("narrows to it, never past it, whichever side it's on", () => {
    assert.equal(meetEffort("hihg", "max"), "hihg");
    assert.equal(meetEffort("max", "hihg"), "hihg");
    assert.equal(meetEffort("low", "high"), "low");
    assert.equal(meetEffort(null, "hihg"), "hihg");
    // And nothing is within it.
    assert.deepEqual(
      choiceBeyond({ effort: "hihg" }, { model: null, effort: "low" }),
      ["effort: low (yours: up to hihg)"],
    );
  });
});
