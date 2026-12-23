// What an agent's calls to Claude used, told to githost (spend-outbox.ts): each counted once however
// long githost is away, over a storage that outlives the object, and the rows it costs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SyncKvStorage } from "@cloudflare/workers-types";
import {
  PAGE,
  SpendOutbox,
  type Told,
  checkThenDrain,
} from "../src/spend-outbox.ts";

const OF = { runnerId: "runner-a", ownerId: 101, agentId: 7 };
const used = (call: string) => ({
  call,
  budgetId: 7,
  at: 1,
  usage: {
    model: "claude-opus-5-5",
    input: 1,
    output: 1,
    cacheCreation: 0,
    cacheRead: 0,
    cacheCreation1h: 0,
    fast: false,
    us: false,
    searches: 0,
  },
});

/** An object's storage, and the rows written to it. */
function storage() {
  const rows = new Map<string, unknown>();
  const seen = { written: 0 };
  const kv: SyncKvStorage = {
    get: <T>(key: string) => structuredClone(rows.get(key)) as T | undefined,
    put: (key, value) => {
      seen.written++;
      rows.set(key, structuredClone(value));
    },
    delete: (key) => {
      seen.written++;
      return rows.delete(key);
    },
    list: <T>(o: Parameters<SyncKvStorage["list"]>[0] = {}) => {
      const keys = [...rows.keys()]
        .filter((k) => k.startsWith(o.prefix ?? "") && k >= (o.start ?? ""))
        .sort();
      if (o.reverse === true) keys.reverse();
      return keys
        .slice(0, o.limit)
        .map((k): [string, T] => [k, rows.get(k) as T]);
    },
  };
  return { rows, seen, kv };
}

/** githost, counting as auth does: a report at or before its stream's mark is counted already. */
function githost() {
  const marks = new Map<string, number>();
  const counted: string[] = [];
  const told: number[] = [];
  const wakes: number[] = [];
  let clock = 0;
  const g = {
    marks,
    counted,
    told,
    wakes,
    /** How it answers the next ones: "lost" counts it, and its answer never arrives. */
    says: "taken" as Told | "away" | "lost",
    meanwhile: undefined as (() => void) | undefined,
    over: (kv: SyncKvStorage) =>
      new SpendOutbox({
        kv,
        tell: async (of, stream, seq, { call }) => {
          assert.deepEqual(of, OF);
          told.push(seq);
          await Promise.resolve();
          if (g.says === "away") throw new Error("away");
          if (g.says === "refused" || g.says === "unproven") return g.says;
          if (seq > (marks.get(stream) ?? 0)) {
            marks.set(stream, seq);
            counted.push(call);
          }
          if (g.says === "lost") throw new Error("no answer");
          return "taken";
        },
        over: async (_of, stream) => {
          await Promise.resolve();
          if (g.says === "away") throw new Error("away");
          g.meanwhile?.();
          g.meanwhile = undefined;
          marks.delete(stream);
          return "taken";
        },
        wakeAt: async (ms) => {
          wakes.push(ms - clock);
          await Promise.resolve();
        },
        now: () => clock,
      }),
    pass: (ms: number) => {
      clock += ms;
    },
  };
  return g;
}

void describe("SpendOutbox", () => {
  void it("writes two rows a report, and keeps only the newest once it's answered", async () => {
    const { rows, seen, kv } = storage();
    const g = githost();
    const outbox = g.over(kv);
    outbox.keep(OF, used("c1"));
    await outbox.drain();
    const first = seen.written;
    for (let i = 2; i <= 11; i++) {
      outbox.keep(OF, used("c" + String(i)));
      await outbox.drain();
    }
    assert.equal(seen.written - first, 20);
    assert.equal(g.counted.length, 11);
    assert.deepEqual(g.wakes, []);
    assert.equal(outbox.waits(), false);
    // The newest, and the stream's name.
    assert.equal(rows.size, 2);
  });

  void it("tells a report again until it's counted, in order, once each, across restarts", async () => {
    const { kv } = storage();
    const g = githost();
    let outbox = g.over(kv);
    g.says = "lost";
    outbox.keep(OF, used("c1"));
    await outbox.drain();
    assert.deepEqual(g.counted, ["c1"]);
    g.says = "away";
    for (const call of ["c2", "c3", "c4"]) {
      outbox.keep(OF, used(call));
      await outbox.drain();
    }
    assert.ok(outbox.waits());
    outbox = g.over(kv);
    g.says = "taken";
    await outbox.drain();
    assert.deepEqual(g.counted, ["c1", "c2", "c3", "c4"]);
    // One that starts again tells the newest again, which counts nothing, and numbers on from it.
    outbox = g.over(kv);
    assert.ok(outbox.waits());
    outbox.keep(OF, used("c5"));
    await outbox.drain();
    assert.deepEqual(g.counted, ["c1", "c2", "c3", "c4", "c5"]);
    assert.deepEqual(g.told.slice(-2), [4, 5]);
  });

  void it("waits longer each time githost is away, two minutes at most, and a new report tries at once", async () => {
    const { kv } = storage();
    const g = githost();
    const outbox = g.over(kv);
    g.says = "away";
    outbox.keep(OF, used("c1"));
    assert.equal(outbox.failing(), undefined);
    for (let i = 0; i < 6; i++) await outbox.drain();
    assert.equal(outbox.failing(), true);
    assert.deepEqual(
      g.wakes,
      [15_000, 30_000, 60_000, 120_000, 120_000, 120_000],
    );
    g.says = "taken";
    outbox.keep(OF, used("c2"));
    await outbox.drain();
    assert.deepEqual(g.counted, ["c1", "c2"]);
    assert.equal(outbox.failing(), false);
  });

  void it("drops what githost refuses, and goes on to the next", async () => {
    const { kv } = storage();
    const g = githost();
    const outbox = g.over(kv);
    g.says = "refused";
    outbox.keep(OF, used("c1"));
    await outbox.drain();
    g.says = "taken";
    outbox.keep(OF, used("c2"));
    await outbox.drain();
    assert.deepEqual(g.counted, ["c2"]);
    assert.equal(outbox.waits(), false);
  });

  void it("keeps a report whose claim githost doesn't take for a day, then lets it go", async () => {
    const { kv } = storage();
    const g = githost();
    const outbox = g.over(kv);
    g.says = "unproven";
    for (const call of ["c1", "c2"]) outbox.keep(OF, used(call));
    await outbox.drain();
    assert.deepEqual(g.told, [1]);
    assert.ok(outbox.waits());
    g.pass(23 * 3_600_000);
    await outbox.drain();
    assert.deepEqual(g.told, [1, 1]);
    g.says = "taken";
    await outbox.drain();
    assert.deepEqual(g.counted, ["c1", "c2"]);
    outbox.keep(OF, used("c3"));
    g.says = "unproven";
    g.pass(2 * 3_600_000);
    await outbox.drain();
    assert.equal(outbox.waits(), false);
    assert.deepEqual(g.counted, ["c1", "c2"]);
  });

  void it("checks the container before it sends what waits, and sends it though the check fails", async () => {
    const done: string[] = [];
    const alarm = (checkAt: number | null | undefined, fails = false) =>
      checkThenDrain({
        checkAt,
        now: 100,
        check: async () => {
          await new Promise((ok) => setTimeout(ok, 5));
          done.push("checked");
          if (fails) throw new Error("the check failed");
        },
        checkLater: async (ms) => {
          await Promise.resolve();
          done.push("later " + String(ms));
        },
        drain: async () => {
          await Promise.resolve();
          done.push("sent");
        },
      });
    await alarm(100);
    await alarm(undefined);
    await alarm(200);
    await alarm(null);
    await assert.rejects(alarm(50, true), /the check failed/);
    assert.deepEqual(done, [
      ...["checked", "sent"],
      ...["checked", "sent"],
      ...["later 200", "sent"],
      "sent",
      ...["checked", "sent"],
    ]);
  });

  void it("keeps one for a report handed over twice, and sends those kept while it sends", async () => {
    const { kv } = storage();
    const g = githost();
    const outbox = g.over(kv);
    outbox.keep(OF, used("c1"));
    outbox.keep(OF, used("c1"));
    const drains = [outbox.drain()];
    for (const call of ["c2", "c3"]) {
      await Promise.resolve();
      outbox.keep(OF, used(call));
      drains.push(outbox.drain());
    }
    await Promise.all(drains);
    assert.deepEqual(g.counted, ["c1", "c2", "c3"]);
    assert.deepEqual(g.told, [1, 2, 3]);
  });

  void it("sends a page at a time, the rest by the alarm, at once", async () => {
    const { kv } = storage();
    const g = githost();
    const outbox = g.over(kv);
    for (let i = 0; i < PAGE + 5; i++) outbox.keep(OF, used("c" + String(i)));
    await outbox.drain();
    assert.equal(g.told.length, PAGE);
    assert.deepEqual(g.wakes, [0]);
    await outbox.drain();
    assert.equal(g.counted.length, PAGE + 5);
  });

  void it("closes once everything is counted, its mark and its rows gone, and a later report counts", async () => {
    const { rows, kv } = storage();
    const g = githost();
    const outbox = g.over(kv);
    outbox.keep(OF, used("c1"));
    g.says = "away";
    assert.equal(await outbox.close(), false);
    g.says = "taken";
    // One kept while githost is told it's over isn't lost.
    g.meanwhile = () => {
      outbox.keep(OF, used("c2"));
    };
    assert.equal(await outbox.close(), false);
    assert.equal(await outbox.close(), true);
    assert.deepEqual(g.counted, ["c1", "c2"]);
    assert.equal(rows.size, 0);
    assert.equal(g.marks.size, 0);
    outbox.keep(OF, used("c3"));
    await outbox.drain();
    assert.deepEqual(g.counted, ["c1", "c2", "c3"]);
  });
});
