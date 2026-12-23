// What reported tokens cost (V9, src/usage/prices.ts): list prices by model id, the longest prefix
// first; a platform prefix, a date or a `[1m]` suffix matches; an unknown model is priced at the
// dearest known, so a budget never under-counts; amounts are micro-dollars, rounded up.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Session from "../src/session/session.ts";
import {
  DEAREST,
  PRICES,
  callMicros,
  costMicros,
  priceOf,
} from "../src/usage/prices.ts";
import { spendsOf } from "../src/usage/usage.ts";

const tokens = (counts: Partial<Session.TokenCounts>): Session.TokenCounts => ({
  input: 0,
  output: 0,
  cacheCreation: 0,
  cacheRead: 0,
  cacheCreation1h: 0,
  ...counts,
});

void describe("prices", () => {
  void it("lists the longest prefix first, so a longer id is never priced as its prefix", () => {
    const lengths = PRICES.map(([id]) => id.length);
    assert.deepEqual(
      lengths,
      lengths.toSorted((a, b) => b - a),
    );
    assert.equal(priceOf("claude-opus-5-5").price.input, 4);
    assert.deepEqual(priceOf("claude-opus-5-6"), priceOf("claude-opus-5-5"));
    assert.deepEqual(
      priceOf("claude-sonnet-5-6"),
      priceOf("claude-sonnet-5-5"),
    );
    assert.equal(priceOf("claude-sonnet-5-6").known, true);
    assert.equal(priceOf("claude-opus-5").price.input, 5);
  });

  void it("matches an id with a platform prefix, a date or a context tag after it", () => {
    for (const model of [
      "claude-opus-5-5[1m]",
      "us.anthropic.claude-opus-5-5",
      "claude-opus-5-5@20260101",
      "CLAUDE-OPUS-5-5-20260101",
    ])
      assert.equal(priceOf(model).known, true, model);
    assert.equal(priceOf("claude-haiku-4-5-20251001").price.output, 5);
  });

  void it("prices another model at the dearest known, and says it didn't know it", () => {
    assert.deepEqual(priceOf("claude-opus-5-50"), {
      price: DEAREST,
      known: false,
    });
    assert.deepEqual(priceOf("gpt-x"), { price: DEAREST, known: false });
  });

  void it("costs each kind of token at its rate, cache writes at 1.25× input", () => {
    // Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 cache write.
    assert.equal(
      costMicros({
        model: "claude-opus-5-5",
        ...tokens({
          input: 1000,
          output: 100,
          cacheRead: 5000,
          cacheCreation: 300,
        }),
      }),
      4000 + 2000 + 1000 + 1500,
    );
  });

  void it("costs the part of the cache writes kept an hour at 2× input", () => {
    // Opus 5.5: 100 at $5 and 200 at $8.
    assert.equal(
      costMicros({
        model: "claude-opus-5-5",
        ...tokens({ cacheCreation: 300, cacheCreation1h: 200 }),
      }),
      500 + 1600,
    );
  });

  void it("rounds a fraction of a micro-dollar up", () => {
    // Haiku 5.5: 10 × 0.1 + 5 × 0.5 = 3.5.
    assert.equal(
      costMicros({
        model: "claude-haiku-5-5",
        ...tokens({ input: 10, output: 5 }),
      }),
      4,
    );
    assert.equal(
      costMicros({ model: "mystery", ...tokens({ output: 1 }) }),
      50,
    );
  });

  void it("prices a call as it ran: in fast mode, in the US alone, and for each web search (#621)", () => {
    const call = (more: Partial<Session.CallTokens>): number =>
      callMicros({
        model: "claude-opus-5-5",
        ...tokens({ input: 1000, output: 100, cacheRead: 5000 }),
        fast: false,
        us: false,
        searches: 0,
        ...more,
      });
    // $4 in, $20 out and $0.20 cached: 4000 + 2000 + 1000.
    assert.equal(call({}), 7000);
    assert.equal(call({ fast: true }), 14_000);
    assert.equal(call({ us: true }), 7700);
    assert.equal(call({ fast: true, us: true }), 15_400);
    assert.equal(call({ searches: 3 }), 37_000);
    // A search isn't dearer for how its call ran.
    assert.equal(call({ fast: true, searches: 1 }), 24_000);
  });

  void it("prices all of a Haiku 5.5 call higher once its prompt is over 100,000 tokens, cached ones included (#621)", () => {
    const call = (cacheRead: number): number =>
      callMicros({
        model: "claude-haiku-5-5",
        ...tokens({ input: 1000, output: 100, cacheRead }),
        fast: false,
        us: false,
        searches: 0,
      });
    // $0.10 in, $0.50 out, $0.01 cached: 100 + 50 + 990.
    assert.equal(call(99_000), 1140);
    // $0.50, $2.50 and $0.05: 500 + 250 + 4950.05.
    assert.equal(call(99_001), 5701);
    // A turn is calls added up, so its length says nothing of a prompt's.
    assert.equal(
      costMicros({
        model: "claude-haiku-5-5",
        ...tokens({ input: 200_000 }),
      }),
      20_000,
    );
  });

  void it("prices what a turn's calls with a long prompt used at the long prompt's price, and the rest as ever (#737)", () => {
    const all = tokens({
      input: 60_000,
      output: 300,
      cacheRead: 150_000,
      cacheCreation: 3000,
      cacheCreation1h: 1000,
    });
    const long = tokens({
      input: 10_000,
      output: 200,
      cacheRead: 100_000,
      cacheCreation: 2000,
      cacheCreation1h: 1000,
    });
    // The rest: 50,000 at $0.10, 100 out at $0.50, 50,000 cached at $0.01 and 1,000 written at $0.125.
    const rest = 5000 + 50 + 500 + 125;
    // The long: 10,000 at $0.50, 200 out at $2.50, 100,000 cached at $0.05, 1,000 written at $0.625 and 1,000 at $1.
    const dear = 5000 + 500 + 5000 + 625 + 1000;
    assert.equal(
      costMicros({ model: "claude-haiku-5-5", ...all, long }),
      rest + dear,
    );
    // One call alone costs what the engine's count of it does.
    assert.equal(
      costMicros({ model: "claude-haiku-5-5", ...long, long }),
      callMicros({
        model: "claude-haiku-5-5",
        ...long,
        fast: false,
        us: false,
        searches: 0,
      }),
    );
    // A model with one price for any length charges no more for them.
    assert.equal(
      costMicros({ model: "claude-opus-5-5", ...all, long }),
      costMicros({ model: "claude-opus-5-5", ...all }),
    );
  });

  void it("costs nothing for no tokens", () => {
    assert.equal(costMicros({ model: "claude-opus-5-5", ...tokens({}) }), 0);
  });
});

void describe("a model with no list price", () => {
  void it("is said once by name when it spends, and no more than twenty of them (#737)", (t) => {
    const said: string[] = [];
    t.mock.method(console, "error", (line: string) => {
      said.push(line);
    });
    const spend = (model: string, output: number): void => {
      spendsOf([{ model, ...tokens({ output }) }]);
    };
    spend("claude-opus-5-5", 1);
    spend("<synthetic>", 0);
    assert.equal(said.length, 0);
    spend("claude-opus-9", 1);
    spend("claude-opus-9", 1);
    assert.deepEqual(said, [
      'usage: no list price for the model "claude-opus-9", so it\'s charged as the dearest',
    ]);
    // A name comes from a report: a line break in it stays inside its quotes, and it's cut short.
    spend("x\n" + "y".repeat(500), 1);
    const long = said.at(-1) ?? "";
    assert.ok(
      long.includes("yyy") && !long.includes("\n") && long.length < 200,
    );
    for (let i = 0; i < 50; i++) spend(`made-up-${String(i)}`, 1);
    assert.equal(said.length, 20);
  });
});
