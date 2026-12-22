// A failed turn's own text as its cause (src/failed-turn.ts): none of the text passes through.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { failedCause, failedWhy } from "../src/failed-turn.ts";

const REFUSED = "Claude's API refused the turn";

void describe("a failed turn's cause", () => {
  void it("is githostd's own sentence or the refusal, with nothing else it was told", () => {
    for (const text of [
      "API Error: 400 tgraw",
      "You've hit your weekly limit tgraw",
      "tgraw",
      "The model refused its last turn, and would refuse it again. tgraw",
      REFUSED,
      "",
    ]) {
      assert.equal(failedCause(text), REFUSED, text);
      for (const failed of ["", "failed: "])
        assert.equal(
          failedWhy(failed + "its last turn failed: " + text),
          failed + "its last turn failed: " + REFUSED,
        );
    }
  });

  void it("says as it is that a session never answered", () => {
    const sentence =
      "It hasn't answered since it was last started, though it was tried again.";
    assert.equal(
      failedWhy("its last turn failed: " + sentence),
      "its last turn failed: " + sentence,
    );
  });

  void it("says githostd's own sentences as they are", () => {
    const source = readFileSync(
      new URL("../../../crates/githostd/src/cause.rs", import.meta.url),
      "utf8",
    );
    for (const cause of [
      "BudgetSpent",
      "Credential",
      "TurnRefused",
      "NoModel",
      "NoKey",
    ]) {
      const sentence = new RegExp(
        "Cause::" + cause + ' => "([^"]+ [^"]+)"',
      ).exec(source)?.[1];
      assert.ok(sentence !== undefined, cause);
      assert.equal(failedCause(sentence), sentence);
    }
  });

  void it("names the model an agent was started on, and nothing that isn't a model's name", () => {
    const source = readFileSync(
      new URL("../../../crates/githostd/src/cause.rs", import.meta.url),
      "utf8",
    );
    const shape = /format!\("(There's no model[^"]+)"\)/.exec(source)?.[1];
    assert.ok(shape !== undefined);
    const named = (name: string) => shape.replace("{m}", name);
    for (const name of ["claude-opus-55", "us.anthropic.claude-x:0", "a[1m]"])
      assert.equal(failedCause(named(name)), named(name));
    for (const name of [
      "",
      "tgraw words",
      "-flag",
      "<b>tgraw</b>",
      "tgraw\n",
      "x".repeat(101),
    ])
      assert.equal(failedCause(named(name)), REFUSED, name);
    assert.equal(failedCause(named("x") + " tgraw"), REFUSED);
    assert.equal(failedCause("tgraw " + named("x")), REFUSED);
  });

  void it("leaves any other why as it was", () => {
    const gaveUp =
      "failed: still on its limit after 24 waits in a row, so it isn't woken again until someone does";
    for (const why of [
      "stopped",
      "",
      "renewed by mona",
      "failed: every container is in use",
      gaveUp,
    ])
      assert.equal(failedWhy(why), why);
  });
});
