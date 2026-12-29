// What githost-runner's Homebrew formula says is the newest (src/release/runner-release.ts), read from a formula
// as scripts/release/formula.ts writes it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_WHY,
  parseFormula,
  storedRunnerRelease,
} from "../src/release/runner-release.ts";

const formula = (...marks: readonly string[]): string =>
  [
    "class GithostRunner < Formula",
    '  homepage "https://githost.ai"',
    '  version "0.9.13"',
    ...marks,
    '  license "MIT"',
    "  on_macos do",
    '      url "https://example.com/runner-v0.9.12/githost-runner-0.9.12.tar.gz"',
    "end",
    "",
  ].join("\n");
const MENDS = "  # mends 0.9.11: Agents no longer lose a message: none.";
const NEEDED = "  # needed 0.9.8: Agents can't start with an older one.";

void describe("the newest githost-runner", () => {
  void it("is the version the formula names, with no marks where it has none", () => {
    assert.deepEqual(parseFormula(formula()), {
      version: "0.9.13",
      mends: undefined,
      needed: undefined,
    });
  });

  void it("comes with what a computer that's behind is missing", () => {
    const read = {
      version: "0.9.13",
      mends: {
        version: "0.9.11",
        why: "Agents no longer lose a message: none.",
      },
      needed: {
        version: "0.9.8",
        why: "Agents can't start with an older one.",
      },
    };
    assert.deepEqual(parseFormula(formula(MENDS, NEEDED)), read);
    assert.deepEqual(
      parseFormula(formula(MENDS, NEEDED).replaceAll("\n", "\r\n")),
      read,
    );
    assert.deepEqual(
      storedRunnerRelease(JSON.parse(JSON.stringify(read))),
      read,
    );
  });

  void it("leaves out a mark it can't read, and keeps the version", () => {
    for (const mark of [
      "  # mends: No version.",
      "  # mends 0.9.11:",
      "  # mends 0.9.11 no colon",
      `  # mends 0.9.11: ${"x".repeat(MAX_WHY + 1)}`,
      "  # mends 0.9.11: A bell \u0007 in it.",
    ])
      assert.deepEqual(
        parseFormula(formula(mark)),
        { version: "0.9.13", mends: undefined, needed: undefined },
        mark,
      );
  });

  void it("is nothing where no version is named", () => {
    assert.equal(parseFormula("<!DOCTYPE html>"), undefined);
    assert.equal(parseFormula('  version "latest"'), undefined);
    for (const v of [null, "0.9.13", {}, { version: 9 }])
      assert.equal(storedRunnerRelease(v), undefined);
  });
});
