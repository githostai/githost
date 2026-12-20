// A push's body never touches the Engine DO's storage while it streams (ingest.ts): a deploy's
// reset stops any in-flight request that does, which cut every push over 1 MiB in flight then.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Ingest, type IngestStore } from "../src/ingest.ts";

/** A store that counts its calls, and throws while `shut` (a reset under way: the call is cut). */
function store(initial: number | undefined): IngestStore & {
  value: number | undefined;
  calls: number;
  shut: boolean;
} {
  const s = {
    value: initial,
    calls: 0,
    shut: false,
    get(): number | undefined {
      s.calls++;
      if (s.shut) throw new Error("storage accessed during shutdown");
      return s.value;
    },
    put(total: number): void {
      s.calls++;
      if (s.shut) throw new Error("storage accessed during shutdown");
      s.value = total;
    },
  };
  return s;
}

void describe("Ingest", () => {
  void it("streams a 50 MB push without a storage call, and writes it at the next call's start", () => {
    const s = store(3);
    const ingest = new Ingest(s);
    assert.equal(ingest.settle(), 3);
    const before = s.calls;
    // The object starts shutting down as the push streams: any storage call would cut it.
    s.shut = true;
    for (let sent = 0; sent < 50 << 20; sent += 1 << 20) ingest.add(1 << 20);
    assert.equal(s.calls, before);
    // The next call's start (on the object, live again).
    s.shut = false;
    assert.equal(ingest.settle(), 3 + (50 << 20));
    assert.equal(s.value, 3 + (50 << 20));
  });

  void it("reads the count once, and writes only what streams added", () => {
    const s = store(undefined);
    const ingest = new Ingest(s);
    assert.equal(ingest.settle(), 0);
    assert.equal(ingest.settle(), 0);
    assert.equal(s.calls, 1);
    assert.equal(s.value, undefined);
    ingest.add(10);
    assert.equal(ingest.settle(), 10);
    assert.equal(s.calls, 2);
  });

  void it("writes only as the count crosses each step, and counts the rest in memory", () => {
    const s = store(0);
    const ingest = new Ingest(s);
    const step = 1 << 20;
    ingest.add(step / 2);
    assert.equal(ingest.settle(step), step / 2);
    assert.equal(s.value, 0, "half a step: not written");
    ingest.add(step / 4);
    assert.equal(ingest.settle(step), (3 * step) / 4);
    assert.equal(s.value, 0);
    ingest.add(step / 2);
    assert.equal(ingest.settle(step), (5 * step) / 4);
    assert.equal(s.value, (5 * step) / 4, "past a step: written");
    // A push that crosses no further step writes nothing more.
    ingest.add(1);
    ingest.settle(step);
    assert.equal(s.value, (5 * step) / 4);
    // An eviction loses less than a step: a new object reads what was written.
    assert.equal(new Ingest(s).settle(step), (5 * step) / 4);
  });

  void it("keeps bytes added before the first read", () => {
    const s = store(100);
    const ingest = new Ingest(s);
    ingest.add(5);
    assert.equal(ingest.settle(), 105);
    assert.equal(s.value, 105);
  });

  void it("starts again from nothing with a new Container", () => {
    const s = store(1 << 30);
    const ingest = new Ingest(s);
    ingest.add(7);
    ingest.reset();
    assert.equal(s.value, 0);
    assert.equal(ingest.settle(), 0);
  });
});
