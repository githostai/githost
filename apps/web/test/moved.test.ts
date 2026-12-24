// lib/account/moved.ts: which of an agent's sessions it moved to, and the words its history has for that.
import assert from "node:assert/strict";
import { test } from "node:test";
import { movedWords, movesOf } from "../src/lib/account/moved.ts";

const on = (
  id: string,
  runner: string,
  startedAt: number,
  endedAt: number | null = null,
  stopCause: "moved" | "stopped" | null = null,
) => ({ id, runner, startedAt, endedAt, stopCause });
const of = (...sessions: ReturnType<typeof on>[]) => [
  ...movesOf(sessions, (s) => (s.runner === "gone" ? null : s.runner)),
];

void test("it moved where it left a session that wasn't over, on another computer", () => {
  const to = (left: string, from: string | null) => [
    ["s2", { left, from, to: "desk" }],
  ];
  // The laptop is still away, and then back.
  assert.deepEqual(
    of(on("s2", "desk", 20), on("s1", "laptop", 10)),
    to("s1", "laptop"),
  );
  assert.deepEqual(
    of(on("s2", "desk", 20), on("s1", "laptop", 10, 90, "moved")),
    to("s1", "laptop"),
  );
  assert.deepEqual(
    of(on("s2", "desk", 20), on("s1", "gone", 10)),
    to("s1", null),
  );
  // Stopped, and later started somewhere else; or started again where it was.
  assert.deepEqual(
    of(on("s2", "desk", 20), on("s1", "laptop", 10, 15, "stopped")),
    [],
  );
  assert.deepEqual(of(on("s2", "desk", 20), on("s1", "desk", 10)), []);
});

void test("the words name both computers where they're known, and why", () => {
  const moved = { left: "s1", from: "sams-laptop", to: "sams-desk" };
  assert.equal(
    movedWords(moved, true),
    "Moved from sams-laptop, which was offline, to sams-desk",
  );
  assert.equal(movedWords(moved, false), "Moved from sams-laptop to sams-desk");
  assert.equal(
    movedWords({ ...moved, from: null }, true),
    "Moved to sams-desk, since its computer was offline",
  );
  assert.equal(
    movedWords({ ...moved, to: null }, true),
    "Moved off sams-laptop, which was offline",
  );
  assert.equal(movedWords({ ...moved, from: null, to: null }, true), null);
});
