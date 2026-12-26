// Whom a deleted secret's page names to be asked about files, and when it says that there may be more (githost#1072).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type MachineRow,
  offOf,
  offUntold,
} from "../src/lib/secrets/gone-off.ts";

const MIN = 60_000;
const row = (
  login: string,
  state: "Shutdown" | "Available",
  since: number,
  repoId: number | null,
  createdAt = 0,
): MachineRow => ({
  accountId: login.length,
  login,
  createdAt,
  machine: {
    size: "standard-1",
    state,
    since,
    idleMinutes: 30,
    repoId,
    mayOpen: true,
  },
  run: {
    state: "none",
    since: 0,
    session: null,
    resting: null,
    cause: "ended",
    last: "s1",
  },
});

void test("offOf: those that went off from the first delete on, and could have had one", () => {
  const gone = { first: 100 * MIN, last: 200 * MIN };
  const rows = [
    row("before", "Shutdown", 90 * MIN, 7),
    row("between", "Shutdown", 150 * MIN, 7),
    row("for-none", "Shutdown", 250 * MIN, null),
    row("elsewhere", "Shutdown", 250 * MIN, 8),
    row("still-on", "Available", 150 * MIN, 7),
    row("made-after-the-last", "Shutdown", 250 * MIN, 7, 210 * MIN),
  ];
  assert.deepEqual(offOf("harbor", 7, rows, gone, []), [
    "harbor/between",
    "harbor/for-none",
  ]);
  // At an organization, whichever repository; and one named to be ended isn't named twice.
  assert.deepEqual(
    offOf("harbor", undefined, [...rows, ...rows], gone, ["harbor/between"]),
    ["harbor/for-none", "harbor/elsewhere"],
  );
});

void test("offUntold: more than one page, or a read that failed, is said", () => {
  const gone = { first: 1, last: 1 };
  assert.equal(offUntold(gone, { next: null }), false);
  assert.equal(offUntold(gone, { next: "x" }), true);
  assert.equal(offUntold(gone, undefined), true);
  assert.equal(offUntold(gone, null), true);
  // Nothing was asked, so there's nothing to say.
  assert.equal(offUntold(undefined, undefined), false);
});
