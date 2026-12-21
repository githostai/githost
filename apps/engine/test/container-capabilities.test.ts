// Nothing in githost's agent and codespace containers holds a capability. Cloudflare starts a container's
// process with Docker's default capabilities in every set, ambient included, whatever its user, so each way
// a container starts clears ambient and inheritable before anything runs, and what it runs then holds none.
// Docker on a person's own machine gives a user other than root none to begin with, so no walk there can
// notice a start that lost the line: this holds it instead.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { startCommand } from "../src/machine-tools.ts";

const CLEARED = [
  "/usr/bin/tini",
  "--",
  "/usr/bin/setpriv",
  "--ambient-caps=-all",
  "--inh-caps=-all",
];

void describe("a container's capabilities", () => {
  void it("are cleared by every entrypoint the agent image's Dockerfile sets, before anything else runs", () => {
    const file = readFileSync(
      new URL("../../../crates/githostd/Dockerfile", import.meta.url),
      "utf8",
    );
    const entrypoints = [...file.matchAll(/^ENTRYPOINT (\[.*\])$/gm)].map(
      (m) => JSON.parse(m[1] ?? "[]") as string[],
    );
    // The standard image and the devcontainer one.
    assert.equal(entrypoints.length, 2);
    for (const line of entrypoints)
      assert.deepEqual(line.slice(0, CLEARED.length), CLEARED);
  });

  void it("are cleared by a codespace's start from its disk, with or without the current tools", () => {
    for (const tools of [
      undefined,
      { of: "d".repeat(64), sha256: "e".repeat(64) },
    ])
      assert.deepEqual(
        startCommand(tools).entrypoint.slice(0, CLEARED.length),
        CLEARED,
      );
  });
});
