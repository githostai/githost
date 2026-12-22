import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cameOf,
  PRESS_WAIT_MS,
  pressed,
  pressedAt,
} from "../src/lib/press.ts";

const at = (since: string) => new URL(`https://githost.test/x?since=${since}`);
const NOW = 1_800_000_000_500;

void test("a page follows a press while its effect may be on its way, and no longer", () => {
  assert.equal(pressedAt(at(pressed(NOW).since), NOW), NOW);
  assert.equal(pressedAt(at(String(NOW)), NOW + PRESS_WAIT_MS - 1), NOW);
  assert.equal(pressedAt(at(String(NOW)), NOW + PRESS_WAIT_MS), undefined);
});

void test("an address can't make a page follow for longer, or for nothing", () => {
  assert.equal(pressedAt(at(String(NOW + 1)), NOW), undefined);
  for (const said of ["", "soon", "-5", "1e12"])
    assert.equal(pressedAt(at(said), NOW), undefined);
  assert.equal(pressedAt(new URL("https://githost.test/x"), NOW), undefined);
});

void test("what a press made is told from what was there, though some dates are kept in whole seconds", () => {
  assert.equal(cameOf(NOW - 500, NOW), true);
  assert.equal(cameOf(NOW + 1, NOW), true);
  assert.equal(cameOf(NOW - 501, NOW), false);
});
