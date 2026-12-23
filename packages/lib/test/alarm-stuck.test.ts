// What an object with an alarm and no queue tells of what keeps failing in it (alarm-stuck.ts), over its storage.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SyncKvStorage } from "@cloudflare/workers-types";
import { sayStuck } from "../src/alarm-stuck.ts";
import type { QueueStuck } from "../src/stuck-step.ts";

const MINUTE = 60_000;
const T0 = Date.UTC(2027, 0, 1);

/** An object whose alarm sends two things, and what it told. */
function object() {
  const rows = new Map<string, unknown>();
  const told: (readonly QueueStuck[])[] = [];
  const seen = { written: 0, away: false };
  const kv: SyncKvStorage = {
    get: <T>(key: string) => structuredClone(rows.get(key)) as T | undefined,
    put: (key, value) => {
      seen.written++;
      rows.set(key, structuredClone(value));
    },
    delete: (key) => rows.delete(key),
    list: () => [],
  };
  const alarm = (
    minute: number,
    disks: boolean | undefined,
    spend: boolean | undefined = false,
  ): Promise<void> =>
    sayStuck(kv, {
      entity: "test",
      steps: [
        { type: "test/disks", means: "stored", failing: disks },
        { type: "test/spend", means: "money", failing: spend },
      ],
      retryMs: MINUTE,
      now: T0 + minute * MINUTE,
      tell: async (stuck) => {
        await Promise.resolve();
        if (seen.away) throw new Error("away");
        told.push(stuck);
      },
    });
  const names = () => told.map((t) => t.map((s) => s.type));
  return { rows, seen, told, names, alarm };
}

void describe("an alarm with no queue", () => {
  void it("writes nothing and tells nothing while nothing fails", async () => {
    const o = object();
    await o.alarm(0, false);
    await o.alarm(1, undefined, undefined);
    assert.equal(o.seen.written, 0);
    assert.deepEqual(o.told, []);
  });

  void it("tells what has failed for half an hour, again each half hour, and that it's over", async () => {
    const o = object();
    await o.alarm(0, true);
    await o.alarm(29, true);
    assert.deepEqual(o.told, []);
    await o.alarm(30, true);
    assert.deepEqual(o.told, [
      [
        {
          type: "test/disks",
          means: "stored",
          since: T0,
          until: T0 + 120 * MINUTE,
        },
      ],
    ]);
    // Not tried this time: it's as it was, and said already.
    await o.alarm(40, undefined);
    assert.equal(o.told.length, 1);
    await o.alarm(60, true);
    assert.equal(o.told.length, 2);
    await o.alarm(61, false);
    assert.deepEqual(o.names(), [["test/disks"], ["test/disks"], []]);
    assert.equal(o.rows.size, 0);
  });

  void it("one that succeeds in between begins its half hour anew", async () => {
    const o = object();
    await o.alarm(0, true);
    await o.alarm(20, false);
    await o.alarm(25, true);
    await o.alarm(50, true);
    assert.deepEqual(o.told, []);
  });

  void it("tells at once when something else is stuck too, and again what couldn't be told", async () => {
    const o = object();
    await o.alarm(0, true);
    await o.alarm(5, true, true);
    o.seen.away = true;
    await o.alarm(30, true, true);
    o.seen.away = false;
    await o.alarm(31, true, true);
    await o.alarm(35, true, true);
    assert.deepEqual(o.names(), [["test/disks"], ["test/disks", "test/spend"]]);
  });
});
