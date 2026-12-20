// What a computer runs (src/runner-versions.ts): a report's versions kept only when they're versions,
// and Claude Code's compared with the oldest githost-runner starts agents on, number by number.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLAUDE_CODE_OLDEST,
  isVersion,
  olderThan,
  versionsOf,
} from "../src/runner-versions.ts";

void describe("versionsOf", () => {
  void it("keeps each version said", () => {
    assert.deepEqual(
      versionsOf({ running: "0.1.0", installed: "0.2.0", claude: "2.1.350" }),
      { running: "0.1.0", installed: "0.2.0", claude: "2.1.350" },
    );
    assert.deepEqual(versionsOf({ running: "0.1.0-dev" }), {
      running: "0.1.0-dev",
      installed: undefined,
      claude: undefined,
    });
  });

  void it("drops a field that isn't a version, and keeps the others", () => {
    assert.deepEqual(
      versionsOf({
        running: "0.1.0",
        installed: "v0.2.0",
        claude: "2.1.350 (Claude Code)",
      }),
      { running: "0.1.0", installed: undefined, claude: undefined },
    );
    assert.deepEqual(
      versionsOf({ running: 1, installed: "1".repeat(41), claude: "" }),
      { running: undefined, installed: undefined, claude: undefined },
    );
  });

  void it("is none for anything but an object", () => {
    for (const v of [undefined, null, "0.1.0", ["0.1.0"], 3])
      assert.equal(versionsOf(v), undefined);
  });
});

void describe("isVersion", () => {
  void it("takes a short version starting with a digit, and nothing else", () => {
    for (const v of ["0", "0.1.0", "2.1.350", "1.0.0+build.5", "0.1.0-dev"])
      assert.equal(isVersion(v), true, v);
    for (const v of ["", "v1", "-1", "1 2", "1/2", "1".repeat(41), 1, null])
      assert.equal(isVersion(v), false, String(v));
    assert.equal(isVersion("1".repeat(40)), true);
  });
});

void describe("olderThan", () => {
  void it("compares by number, part by part", () => {
    assert.equal(olderThan("2.1.347", "2.1.348"), true);
    assert.equal(olderThan("2.1.348", "2.1.348"), false);
    assert.equal(olderThan("2.1.1000", "2.1.348"), false);
    assert.equal(olderThan("2.0.999", "2.1.0"), true);
    assert.equal(olderThan("10.0.0", "9.9.9"), false);
  });

  void it("counts a missing part as 0", () => {
    assert.equal(olderThan("2.1", "2.1.0"), false);
    assert.equal(olderThan("2.1", "2.1.1"), true);
    assert.equal(olderThan("2.1.0.1", "2.1"), false);
  });

  void it("ignores a suffix, and calls what isn't a version not older", () => {
    assert.equal(olderThan("2.1.348-dev", "2.1.348"), false);
    assert.equal(olderThan("2.1.347 (Claude Code)", "2.1.348"), true);
    assert.equal(olderThan("unknown", "2.1.348"), false);
  });

  void it("holds the oldest Claude Code githost-runner starts agents on", () => {
    assert.equal(CLAUDE_CODE_OLDEST, "2.1.348");
    assert.equal(olderThan("2.1.347", CLAUDE_CODE_OLDEST), true);
  });
});
