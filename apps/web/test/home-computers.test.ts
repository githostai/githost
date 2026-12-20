// Home's rows for computers that wait for their answer (lib/home/computers.ts, githost#241).
import assert from "node:assert/strict";
import { test } from "node:test";
import { COMPUTERS_SHOWN, computersOf } from "../src/lib/home/computers.ts";

void test("each computer waiting is a row to its own page, the first few and how many more", () => {
  const waiting = Array.from({ length: COMPUTERS_SHOWN + 2 }, (_, i) => ({
    machineId: `machine-${String(i)}`,
    name: `laptop ${String(i)}`,
  }));
  const rows = computersOf(waiting);
  assert.equal(rows.shown.length, COMPUTERS_SHOWN);
  assert.equal(rows.more, 2);
  assert.deepEqual(rows.shown[0], {
    name: "laptop 0",
    href: "/settings/runners/computers/machine-0",
  });
  // An id is put in the address as a part of it, whatever it holds.
  assert.equal(
    computersOf([{ machineId: "a/b c", name: "x" }]).shown[0]?.href,
    "/settings/runners/computers/a%2Fb%20c",
  );
  assert.deepEqual(computersOf([]), { shown: [], more: 0 });
});
