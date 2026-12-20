// Test switches stay out of shipped code (switches.ts): what counts as shipped, which
// names are switches, and that no shipped file reads one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { checkSwitches, ships, switchesIn } from "./switches.ts";

void test("ships: an app's source and its wrangler config, not its tests or scripts", () => {
  assert.equal(ships("apps/repo/src/hooks/hooks-ops.ts"), true);
  assert.equal(ships("apps/repo/wrangler.jsonc"), true);
  assert.equal(ships("apps/repo/wrangler.production.jsonc"), true);
  assert.equal(ships("apps/repo/test/hooks.test.ts"), false);
  assert.equal(ships("tests/api/run.ts"), false);
  assert.equal(ships("scripts/serve-system.ts"), false);
});

void test("switchesIn: DEV_*, *_PRIVATE_TARGETS, *_ALLOW_LOOPBACK, and nothing else", () => {
  const D = "DEV" + "_CLOCK";
  const W = "WEBHOOK" + "_PRIVATE_TARGETS";
  const L = "OAUTH_CIMD" + "_ALLOW_LOOPBACK";
  assert.deepEqual(
    switchesIn(`env.${W} === "allow" || env.${D} || env.${L} || env.${D}`),
    [D, L, W].sort(),
  );
  assert.deepEqual(
    switchesIn("env.REPACK_MAX_BYTES; env.DEVICE; PRIVATE_TARGET"),
    [],
  );
});

void test("the tree is clean: shipped code reads no switch", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  assert.deepEqual(checkSwitches(root), []);
});
