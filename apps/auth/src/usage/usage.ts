// What a turn or a call to Claude used, as it goes on a budget's ledger: one spend for each model, at
// Anthropic's list prices (prices.ts), its tokens by what they cost: read afresh, read from the
// cache, or written.
import type * as Session from "../session/session.ts";
import { callMicros, costMicros, priceOf } from "./prices.ts";

/** What one model used in a turn or a call. */
interface UsageSpend extends Session.ModelTokens {
  readonly microUsd: number;
}

/** The most unlisted models one isolate says: their names come from reports, so they could be anything. */
const UNLISTED_SAID = 20;
const unlisted = new Set<string>();

/**
 * Logs a model that spends and isn't in the price list, once in an isolate: it's charged at the dearest
 * model's price until prices.ts lists it, which nobody else would notice (githost#737). The message
 * begins "usage: no list price", to search the logs by.
 */
function sayUnlisted(model: string): void {
  const name = model.slice(0, 80);
  if (
    priceOf(model).known ||
    unlisted.has(name) ||
    unlisted.size >= UNLISTED_SAID
  )
    return;
  unlisted.add(name);
  console.error(
    "usage: no list price for the model " +
      JSON.stringify(name) +
      ", so it's charged as the dearest",
  );
}

/** What one call to Claude used, priced as it ran. */
const spendOfCall = (call: Session.CallTokens): UsageSpend =>
  said({
    model: call.model,
    uncached: call.input + call.cacheCreation,
    cached: call.cacheRead,
    output: call.output,
    microUsd: callMicros(call),
  });

/** `spend`, its model said if it's charged at a price that isn't its own. */
function said(spend: UsageSpend): UsageSpend {
  if (spend.microUsd > 0) sayUnlisted(spend.model);
  return spend;
}

/** A turn's use by model, priced: the helpers' with the main conversation's. */
function spendsOf(usage: readonly Session.TurnTokens[]): UsageSpend[] {
  const sums = new Map<string, UsageSpend>();
  for (const m of usage) {
    const was = sums.get(m.model);
    sums.set(m.model, {
      model: m.model,
      uncached: (was?.uncached ?? 0) + m.input + m.cacheCreation,
      cached: (was?.cached ?? 0) + m.cacheRead,
      output: (was?.output ?? 0) + m.output,
      microUsd: (was?.microUsd ?? 0) + costMicros(m.model, m),
    });
  }
  return [...sums.values()].map(said);
}

export type { UsageSpend as Spend };
export { spendOfCall, spendsOf };
