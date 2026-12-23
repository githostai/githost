// The line an agent's page has when its budget runs low (lib/account/budget-low.ts, githost/program#304):
// what's left, and about how long that is while it works.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lowWords } from "../src/lib/account/budget-low.ts";
import type { Budget } from "../src/lib/sessions.ts";

const budget = (over: Partial<Budget>): Budget => ({
  budget: 100,
  spent: 88,
  allotted: 0,
  headroom: 12,
  exhausted: false,
  exhaustedAt: null,
  unpriced: [],
  low: { perHour: 18 },
  spentBelow: 0,
  below: null,
  ...over,
});

void test("low: what's left, and about how long at its pace, while it works", () => {
  assert.equal(lowWords(budget({}), true), "$12.00 left, about 40 minutes");
  assert.equal(
    lowWords(budget({ low: { perHour: 600 } }), true),
    "$12.00 left, under 5 minutes",
  );
  // Not running, it isn't spending; and without a pace there's nothing to go by.
  assert.equal(lowWords(budget({}), false), "$12.00 left");
  assert.equal(lowWords(budget({ low: { perHour: 0 } }), true), "$12.00 left");
  // Under a cent is still something.
  assert.equal(lowWords(budget({ headroom: 0.006 }), false), "<$0.01 left");
});

void test("not low, or spent: nothing", () => {
  assert.equal(lowWords(budget({ low: null }), true), null);
  assert.equal(
    lowWords(budget({ exhausted: true, exhaustedAt: 1, headroom: 0 }), true),
    null,
  );
});
