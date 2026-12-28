// The code cache alone (code-cache.ts), on a KV fake: what it keeps, what it never keeps, and that
// a KV failure only costs the engine's call.
import { describe, expect, it, vi } from "vitest";
import {
  KEEPS_MS,
  LOOKS_AGAIN_MS,
  LOOKS_MS,
  MAX_VALUE,
  MOST_KEEPING,
  TTL_S,
  cachedRead,
  keyOf,
  type CodeCacheKv,
} from "../src/code/code-cache.ts";
import type * as Engine from "../src/repo/engine-port.ts";

/** A KV of strings, counting its calls; `failing` throws on every call. */
function kv(failing = false) {
  const values = new Map<string, string>();
  const puts: { key: string; ttl: number }[] = [];
  const store: CodeCacheKv = {
    get(key) {
      if (failing) return Promise.reject(new Error("kv down"));
      const v = values.get(key);
      return Promise.resolve(v === undefined ? null : JSON.parse(v));
    },
    put(key, value, options) {
      if (failing) return Promise.reject(new Error("kv down"));
      values.set(key, value);
      puts.push({ key, ttl: options.expirationTtl });
      return Promise.resolve();
    },
  };
  return { store, values, puts };
}

const SCOPE = { repoId: 7, epoch: 0 };
const PARAMS = { commit: "a".repeat(40), path: "" };

/** An engine that answers `answer`, counting its calls. */
function engine<T>(answer: Engine.Answer<T>) {
  const asked = { n: 0 };
  return {
    asked,
    ask: () => {
      asked.n++;
      return Promise.resolve(answer);
    },
  };
}

describe("code cache", () => {
  it("keeps an answer, a JSON null too, for a day, and answers it without the engine", async () => {
    const k = kv();
    const e = engine({ ok: true, value: null });
    expect(
      await cachedRead(
        k.store,
        SCOPE,
        "readme",
        PARAMS,
        { now: 0, looksFrom: 0 },
        e.ask,
      ),
    ).toEqual({
      ok: true,
      value: null,
    });
    expect(
      await cachedRead(
        k.store,
        SCOPE,
        "readme",
        PARAMS,
        { now: 0, looksFrom: 0 },
        e.ask,
      ),
    ).toEqual({
      ok: true,
      value: null,
    });
    expect(e.asked.n).toBe(1);
    expect(k.puts.map((p) => p.ttl)).toEqual([TTL_S]);
  });

  it("keys by repository, epoch, action and params: any of them changed is another read", async () => {
    const base = await keyOf(SCOPE, "tree", PARAMS);
    expect(base).toMatch(/^code\/7\/0\/tree\/v\d+\/[0-9a-f]{64}$/);
    const others = await Promise.all([
      keyOf({ repoId: 8, epoch: 0 }, "tree", PARAMS),
      keyOf({ repoId: 7, epoch: 1 }, "tree", PARAMS),
      keyOf(SCOPE, "log", PARAMS),
      keyOf(SCOPE, "tree", { ...PARAMS, path: "src" }),
    ]);
    expect(new Set([base, ...others]).size).toBe(5);
  });

  it("never keeps a refusal or an answer past MAX_VALUE", async () => {
    const k = kv();
    const refused = engine<unknown>({
      ok: false,
      status: 404,
      message: "unknown commit",
    });
    await cachedRead(
      k.store,
      SCOPE,
      "commit",
      PARAMS,
      { now: 0, looksFrom: 0 },
      refused.ask,
    );
    await cachedRead(
      k.store,
      SCOPE,
      "commit",
      PARAMS,
      { now: 0, looksFrom: 0 },
      refused.ask,
    );
    expect(refused.asked.n).toBe(2);
    const big = engine({ ok: true, value: "x".repeat(MAX_VALUE) });
    await cachedRead(
      k.store,
      SCOPE,
      "blame",
      PARAMS,
      { now: 0, looksFrom: 0 },
      big.ask,
    );
    expect(k.values.size).toBe(0);
  });

  it("passes on an answer whose highlighting was late without keeping it, and keeps the next", async () => {
    const k = kv();
    const late = engine({ ok: true, value: { oid: "c", hlLate: true } });
    const whole = engine({ ok: true, value: { oid: "c", hl: [1] } });
    const read = (ask: typeof late.ask | typeof whole.ask) =>
      cachedRead<unknown>(
        k.store,
        SCOPE,
        "commit",
        PARAMS,
        { now: 0, looksFrom: 0 },
        ask,
      );
    expect(await read(late.ask)).toEqual({
      ok: true,
      value: { oid: "c", hlLate: true },
    });
    expect(k.values.size).toBe(0);
    expect(await read(whole.ask)).toEqual({
      ok: true,
      value: { oid: "c", hl: [1] },
    });
    expect(await read(late.ask)).toEqual({
      ok: true,
      value: { oid: "c", hl: [1] },
    });
    expect([late.asked.n, whole.asked.n]).toEqual([1, 1]);
  });

  it("answers without waiting for the answer to be kept", async () => {
    const e = engine({ ok: true, value: { total: 0 } });
    let puts = 0;
    const slow: CodeCacheKv = {
      get: () => Promise.resolve(null),
      put: () => {
        puts++;
        return new Promise(() => {});
      },
    };
    expect(
      await cachedRead(
        slow,
        SCOPE,
        "commit",
        PARAMS,
        { now: 0, looksFrom: 0 },
        e.ask,
      ),
    ).toEqual({
      ok: true,
      value: { total: 0 },
    });
    expect(puts).toBe(1);
  });

  it("keeps at most a few answers at once, gives the rest unkept, and keeps again once those are done", async () => {
    const ends: (() => void)[] = [];
    const slow = {
      ...kv().store,
      put: () =>
        new Promise<void>((resolve) => {
          ends.push(resolve);
        }),
    };
    const e = engine({ ok: true, value: { total: 0 } });
    const keeping = { now: 0, looksFrom: 0 };
    const read = (n: number) =>
      cachedRead(slow, SCOPE, "compare", { ...PARAMS, n }, keeping, e.ask);
    const all = await Promise.all(
      Array.from({ length: 20 }, (_, n) => read(n)),
    );
    expect(all.every((a) => a.ok)).toBe(true);
    expect(ends.length).toBe(MOST_KEEPING);
    for (const end of ends.splice(0)) end();
    await vi.waitFor(() => {
      expect(keeping.now).toBe(0);
    });
    await read(20);
    expect(ends.length).toBe(1);
  });

  it("gives a place back when a put never answers, once however late it does", async () => {
    vi.useFakeTimers();
    try {
      const ends: (() => void)[] = [];
      const stuck = {
        ...kv().store,
        put: () =>
          new Promise<void>((resolve) => {
            ends.push(resolve);
          }),
      };
      const e = engine({ ok: true, value: { total: 0 } });
      const keeping = { now: 0, looksFrom: 0 };
      for (let n = 0; n < MOST_KEEPING; n++)
        await cachedRead(
          stuck,
          SCOPE,
          "compare",
          { ...PARAMS, n },
          keeping,
          e.ask,
        );
      expect(keeping.now).toBe(MOST_KEEPING);
      await vi.advanceTimersByTimeAsync(KEEPS_MS);
      expect(keeping.now).toBe(0);
      for (const end of ends) end();
      await vi.advanceTimersByTimeAsync(0);
      expect(keeping.now).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks the engine when KV hasn't answered in time, and doesn't look there again for a while", async () => {
    vi.useFakeTimers();
    try {
      const e = engine({ ok: true, value: { total: 0 } });
      let gets = 0;
      const stuck: CodeCacheKv = {
        ...kv().store,
        get: () => {
          gets++;
          return new Promise(() => {});
        },
      };
      const keeping = { now: 0, looksFrom: 0 };
      const read = () =>
        cachedRead(stuck, SCOPE, "compare", PARAMS, keeping, e.ask);
      const first = read();
      await vi.advanceTimersByTimeAsync(LOOKS_MS - 1);
      expect(e.asked.n).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(await first).toEqual({ ok: true, value: { total: 0 } });
      // The next is answered with no wait, and leaves KV alone.
      expect(await read()).toEqual({ ok: true, value: { total: 0 } });
      expect([gets, e.asked.n]).toEqual([1, 2]);
      await vi.advanceTimersByTimeAsync(LOOKS_AGAIN_MS);
      const later = read();
      expect(gets).toBe(1);
      await vi.advanceTimersByTimeAsync(LOOKS_MS);
      expect(await later).toEqual({ ok: true, value: { total: 0 } });
      expect(gets).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks the engine when KV fails, and answers it", async () => {
    const e = engine({ ok: true, value: { total: 0 } });
    expect(
      await cachedRead(
        kv(true).store,
        SCOPE,
        "tree",
        PARAMS,
        { now: 0, looksFrom: 0 },
        e.ask,
      ),
    ).toEqual({ ok: true, value: { total: 0 } });
    expect(e.asked.n).toBe(1);
  });
});
