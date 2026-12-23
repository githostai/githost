import assert from "node:assert/strict";
import { test } from "node:test";
import { noteSlowWrites } from "../src/slow-writes.ts";

/** An object whose storage confirms when told to, on a clock of its own. */
function object() {
  let settle: { ok: () => void; fail: (error: Error) => void } = {
    ok: () => {},
    fail: () => {},
  };
  let clock = 0;
  let syncs = 0;
  return {
    id: { name: "r23", toString: () => "ab12" },
    storage: {
      sync: () => {
        syncs += 1;
        return new Promise<void>((ok, fail) => {
          settle = { ok, fail };
        });
      },
    },
    now: () => clock,
    after: (ms: number, error?: Error) => {
      clock += ms;
      if (error === undefined) settle.ok();
      else settle.fail(error);
    },
    syncs: () => syncs,
  };
}

void test("a write slow to be confirmed is said once, with how long everything waited", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const o = object();
  const said = (): string[] =>
    warn.mock.calls.map((c) => String(c.arguments[0]));
  const quick = noteSlowWrites("Repo", o, o.now);
  o.after(40);
  await quick;
  assert.deepEqual(said(), []);
  // What ends while it's waited for adds no wait of its own, so one stall is one line.
  const slow = noteSlowWrites("Repo", o, o.now);
  await noteSlowWrites("Repo", o, o.now);
  assert.equal(o.syncs(), 2);
  o.after(20_300);
  await slow;
  assert.deepEqual(said(), [
    "Repo r23: its storage took 20.3 s to confirm a write, and every answer it had waited for that",
  ]);
});

void test("a write that's never confirmed is said too, and throws nowhere", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const o = object();
  const lost = noteSlowWrites("Repo", o, o.now);
  o.after(300, new Error("storage operation exceeded timeout"));
  await lost;
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /failed after 0\.3 s/);
});
