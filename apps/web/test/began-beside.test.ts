// Why a new agent began on githost though its owner has a computer (lib/started.ts beganBeside, githost#870).
import assert from "node:assert/strict";
import { test } from "node:test";
import { beganBeside } from "../src/lib/started.ts";

const s = {
  place: "githost",
  startedBy: "ines/tide-lead",
  overflowed: null,
  cause: null,
} as const;
const of = { only: true, unchosen: true, elsewhere: true };

void test("a first session began beside the agent that started it, where nobody chose and there's somewhere else", () => {
  assert.equal(beganBeside(s, of), true);
  // It goes back where it ran, was sent there, or there was nowhere else to go.
  assert.equal(beganBeside(s, { ...of, only: false }), false);
  assert.equal(beganBeside(s, { ...of, unchosen: false }), false);
  assert.equal(beganBeside(s, { ...of, unchosen: undefined }), false);
  assert.equal(beganBeside(s, { ...of, elsewhere: false }), false);
  // A person started it, or it's on a computer.
  assert.equal(beganBeside({ ...s, startedBy: "ines" }, of), false);
  assert.equal(beganBeside({ ...s, place: "computer" }, of), false);
});
