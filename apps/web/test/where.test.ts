// Where an agent runs, as its forms offer it and its page says it (lib/where.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  choiceOf,
  heldIn,
  overflowWords,
  placeWords,
  whereChoices,
  whereOf,
  type ClaudeHere,
} from "../src/lib/where.ts";
import { runnerOf, type Runner } from "../src/lib/sessions.ts";

const runner = (id: string, name: string, online: boolean): Runner =>
  runnerOf({ id, name, kind: "local", capacity: 2, online });
const studio = runner("r1", "studio", false);
const laptop = runner("r2", "laptop", true);
const claude = (
  credential: NonNullable<ClaudeHere["credential"]>,
): ClaudeHere => ({ containers: true, credential });
const kept = claude({ state: "kept" });

const offered = (
  runners: readonly Runner[],
  here: ClaudeHere | null,
  maySet = true,
) => whereChoices({ runners, claude: here, maySet, whose: "your" });

void describe("what a form offers", () => {
  void it("is each computer, one that's on first, then githost, then the one and the other", () => {
    assert.deepEqual(
      offered([studio, laptop], kept).map((c) => [c.value, c.label]),
      [
        ["r2", "On laptop"],
        ["r1", "On studio"],
        ["githost", "On githost"],
        [
          "computer-or-githost",
          "On one of your computers, or on githost when they’re off or full",
        ],
      ],
    );
    assert.deepEqual(
      offered([studio], kept).map((c) => [c.value, c.label]),
      [
        ["r1", "On studio"],
        ["githost", "On githost"],
        [
          "computer-or-githost:r1",
          "On studio, or on githost when it’s off or full",
        ],
      ],
    );
  });

  void it("leaves out what can't be had: githost with no credential to set, the both without a computer", () => {
    const none = claude({ state: "none" });
    assert.deepEqual(
      offered([studio], none, false).map((c) => c.value),
      ["r1"],
    );
    assert.deepEqual(
      offered([], kept).map((c) => c.value),
      ["githost"],
    );
    assert.deepEqual(offered([], null), []);
    // Whoever may set the credential is told what's missing, on both lines that need it.
    const [, githost, both] = offered([studio], none);
    assert.match(githost?.detail ?? "", /^Once your Claude API key is set/);
    assert.match(both?.detail ?? "", /once your Claude API key is set/);
    const [, named] = offered(
      [studio],
      claude({ state: "not-chosen", secret: "ANTHROPIC_API_KEY" }),
    );
    assert.match(named?.detail ?? "", /^Once ANTHROPIC_API_KEY is for it/);
  });
});

void describe("a choice", () => {
  void it("goes through a form and back", () => {
    for (const where of [
      "githost",
      "computer",
      "r1",
      "computer-or-githost",
      "computer-or-githost:r1",
    ]) {
      const choice = choiceOf(where);
      assert.ok(choice !== null);
      assert.equal(whereOf(choice), where);
    }
    assert.equal(choiceOf(""), null);
  });

  void it("marks the line for a computer or else githost, whichever computer it named", () => {
    const choices = offered([studio, laptop], kept);
    const both = { place: "computer-or-githost", runner: "r1" } as const;
    assert.equal(heldIn(choices, both), "computer-or-githost");
    assert.equal(heldIn(choices, { place: "computer", runner: "r1" }), "r1");
    assert.equal(heldIn(choices, { place: "computer", runner: "r9" }), null);
    assert.equal(heldIn(choices, null), null);
  });

  void it("is said in words", () => {
    const words = (where: string): string => {
      const choice = choiceOf(where);
      assert.ok(choice !== null);
      return placeWords(choice, [studio]);
    };
    assert.equal(words("r1"), "on studio");
    assert.equal(words("githost"), "on githost");
    assert.equal(words("computer"), "on its owner’s computers");
    assert.equal(
      words("computer-or-githost:r1"),
      "on studio, or on githost when it’s off or full",
    );
    assert.equal(overflowWords("full"), "because its computer was full");
  });
});
