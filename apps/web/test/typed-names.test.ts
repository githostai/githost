// lib/repo/typed-names.ts: an agent of the repository's owner is found by the name its pages show (githost#157).
import assert from "node:assert/strict";
import { test } from "node:test";
import { idTyped, namesToAsk } from "../src/lib/repo/typed-names.ts";

const FULL = "harbor/host";

void test("a bare name is asked for as a login and as the owner's agent", () => {
  assert.deepEqual(namesToAsk(["platform-head", "mara/scout"], FULL), [
    "platform-head",
    "harbor/platform-head",
    "mara/scout",
  ]);
});

void test("a bare name is the owner's agent, where nobody has that login", () => {
  const ids = new Map([
    ["harbor/platform-head", 7],
    ["harbor/mara", 8],
    ["mara", 9],
  ]);
  assert.equal(idTyped("Platform-Head", FULL, ids), 7);
  assert.equal(idTyped("harbor/platform-head", FULL, ids), 7);
  assert.equal(idTyped("mara", FULL, ids), 9);
  assert.equal(idTyped("nobody", FULL, ids), undefined);
  // Another owner's agent is only ever named whole.
  assert.equal(idTyped("platform-head", "tides/host", ids), undefined);
});
