// What the codespace page tells someone it can't open for: each refusal the back end sends, by its type.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  limitedAtOf,
  limitLookMs,
  refusalOf,
} from "../src/lib/machine-view.ts";

void test("a refusal is read by its type, before its status", () => {
  const kinds = [
    [409, "no-machine", "no-machine"],
    [409, "not-running", "asleep"],
    [409, "own-computer", "own-computer"],
    [403, "over-limit", "limit"],
    [403, "machine-login-person-only", "login"],
    [403, "machine-secrets-person-only", "secrets"],
    [403, "machine-person-only", "person-only"],
  ] as const;
  for (const [status, type, kind] of kinds)
    assert.equal(refusalOf(status, type, "said").kind, kind, type);
});

void test("a refusal without a type is read by its status", () => {
  const kinds = [
    [401, "signed-out"],
    [403, "not-yours"],
    [404, "not-yours"],
    [409, "no-machine"],
    [502, "unreachable"],
  ] as const;
  for (const [status, kind] of kinds)
    assert.equal(refusalOf(status, undefined, undefined).kind, kind);
});

void test("a Claude login's refusal keeps auth's own sentence", () => {
  const line = "Runs on ada's Claude login, so only ada can open its codespace";
  assert.deepEqual(refusalOf(403, "machine-login-person-only", line), {
    kind: "login",
    line,
  });
});

void test("a limit's refusal says the server's own reason, as a sentence", () => {
  assert.deepEqual(refusalOf(403, "over-limit", "this account's limit"), {
    kind: "limit",
    line: "This account's limit.",
  });
});

void test("when the month's machine time runs out is read from an answer, and asked again whether or not one is in sight", () => {
  const at = (v: string) => limitedAtOf(new Headers({ "x-limited-at": v }));
  assert.equal(at("1797652018577"), 1_797_652_018_577);
  assert.equal(at("soon"), null);
  assert.equal(limitedAtOf(new Headers()), null);
  const min = 60_000;
  // None in sight: another machine starting may bring one.
  assert.equal(limitLookMs(null, 0), 2 * min);
  assert.equal(limitLookMs(10_000 * min, 0), 2 * min);
  // About to be: asked as it is, so the page says it then.
  assert.equal(limitLookMs(min, 0), min);
  assert.equal(limitLookMs(5, 0), 1_000);
  // Past: it may be raised.
  assert.equal(limitLookMs(0, 5 * min), 2 * min);
});
