// A key's limit counted over its period (src/limits.ts): what's under, what's refused, and how
// the period before still counts.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { charge, type Limit, type Window } from "../src/limits.ts";

const PERIOD_MS = 60_000;

/** Charge `n` requests at `at`, from `window`: how many were under, and the window after. */
function spend(
  window: Window | undefined,
  n: number,
  limit: number,
  at: number,
): { readonly under: number; readonly window: Window | undefined } {
  let w = window;
  let under = 0;
  for (let i = 0; i < n; i++) {
    const r = charge(w, { limit, periodMs: PERIOD_MS } satisfies Limit, at);
    w = r.window;
    if (r.ok) under += 1;
  }
  return { under, window: w };
}

const MINUTE = 10 * PERIOD_MS;

void describe("an address's minute", () => {
  void it("lets the limit through and refuses the rest, without counting a refusal", () => {
    const { under, window } = spend(undefined, 650, 600, MINUTE + 1_000);
    assert.equal(under, 600);
    assert.equal(window?.count, 600);
  });

  void it("still counts the minute before for the part of it within the last 60 seconds", () => {
    const full = spend(undefined, 600, 600, MINUTE + PERIOD_MS - 1).window;
    // A tenth into the next minute nine tenths of the last one still count: a tenth more is under.
    assert.equal(
      spend(full, 100, 600, MINUTE + PERIOD_MS + PERIOD_MS / 10).under,
      60,
    );
    // Halfway through, half of it does.
    assert.equal(
      spend(full, 400, 600, MINUTE + PERIOD_MS + PERIOD_MS / 2).under,
      300,
    );
    // A minute on, none of it.
    assert.equal(spend(full, 700, 600, MINUTE + 2 * PERIOD_MS).under, 600);
  });

  void it("forgets a count older than the minute before", () => {
    const full = spend(undefined, 600, 600, MINUTE).window;
    assert.equal(spend(full, 600, 600, MINUTE + 3 * PERIOD_MS).under, 600);
  });
});
