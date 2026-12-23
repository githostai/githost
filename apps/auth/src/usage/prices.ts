// Spend (V9; docs/contributing/agents.md): what reported tokens cost, in notional USD at
// Anthropic's list prices. Notional: githost bills nobody for it. Amounts are integer micro-dollars
// (1 USD = 1_000_000), so sums never drift.
import * as Session from "../session/session.ts";

/** One USD in micro-dollars. */
const USD = 1_000_000;

/** What tokens cost, USD per million (so micro-dollars per token). */
interface Rates {
  readonly input: number;
  readonly output: number;
  /** A prompt-cache read. */
  readonly cacheRead: number;
  /** A prompt-cache write kept five minutes: 1.25× input. */
  readonly cacheWrite: number;
  /** One kept an hour: 2× input. */
  readonly cacheWrite1h: number;
}

/** A model's list prices. */
interface Price extends Rates {
  /** What every token of a call costs once its prompt is over so many tokens, cached ones included. */
  readonly long?: { readonly over: number; readonly price: Rates } | undefined;
}

/** A model's price, and whether githost knew it (false: priced at the dearest). */
interface Priced {
  readonly price: Price;
  readonly known: boolean;
}

/** What a call in fast mode costs, times its price, where the model has one. */
const FAST = 2;
/** What a call run in the US alone costs, in tenths of its price. */
const US_ONLY_TENTHS = 11;
/** One web search, in micro-dollars: $10 a thousand. */
const WEB_SEARCH = 10_000;

const price = (input: number, output: number, cacheRead: number): Rates => ({
  input,
  output,
  cacheRead,
  cacheWrite: input * 1.25,
  cacheWrite1h: input * 2,
});

/**
 * List prices by model id prefix, as of 2026-12-22
 * (platform.claude.com/docs/en/about-claude/pricing), longest first. A reported id matches with a platform's prefix (`us.anthropic.`), a date
 * (`-20251001`, `@20251001`) or a `[1m]` after it; anything else is another model.
 */
const LISTED: readonly (readonly [string, Price])[] = [
  ["claude-fable-5-2", price(8, 40, 0.2)],
  ["claude-mythos-5-2", price(8, 40, 0.2)],
  ["claude-fable-5-1", price(10, 50, 0.25)],
  ["claude-mythos-5-1", price(10, 50, 0.25)],
  ["claude-fable-5", price(10, 50, 1)],
  ["claude-mythos-5", price(10, 50, 1)],
  ["claude-opus-5-6", price(4, 20, 0.2)],
  ["claude-opus-5-5", price(4, 20, 0.2)],
  ["claude-opus-5", price(5, 25, 0.5)],
  ["claude-opus-4-8", price(5, 25, 0.5)],
  ["claude-opus-4-7", price(5, 25, 0.5)],
  ["claude-opus-4-6", price(5, 25, 0.5)],
  ["claude-opus-4-5", price(5, 25, 0.5)],
  ["claude-opus-4-1", price(15, 75, 1.5)],
  ["claude-opus-4", price(15, 75, 1.5)],
  ["claude-sonnet-5-6", price(2, 10, 0.1)],
  ["claude-sonnet-5-5", price(2, 10, 0.1)],
  ["claude-sonnet-5", price(2, 10, 0.2)],
  ["claude-sonnet-4-6", price(3, 15, 0.3)],
  ["claude-sonnet-4-5", price(3, 15, 0.3)],
  ["claude-sonnet-4", price(3, 15, 0.3)],
  [
    "claude-haiku-5-5",
    {
      ...price(0.1, 0.5, 0.01),
      long: { over: Session.LONG_PROMPT, price: price(0.5, 2.5, 0.05) },
    },
  ],
  ["claude-haiku-4-5", price(1, 5, 0.1)],
];
const PRICES = LISTED.toSorted((a, b) => b[0].length - a[0].length);

/** The dearest model still offered to everyone: what an unknown one is priced at, so a budget holds for a model newer than this list. */
const DEAREST: Price = price(10, 50, 1);

/** What may follow a model's id: a date, a context-window tag, a platform's version. */
const SUFFIX = /^(?:[-@]\d{8})?(?:\[[a-z0-9]+\])?(?:-v\d+(?::\d+)?)?$/;

/** A model's price, and whether it was known. */
function priceOf(model: string): Priced {
  const lc = model.toLowerCase();
  const at = lc.indexOf("claude-");
  const id = at < 0 ? lc : lc.slice(at);
  for (const [prefix, listed] of PRICES)
    if (id.startsWith(prefix) && SUFFIX.test(id.slice(prefix.length)))
      return { price: listed, known: true };
  return { price: DEAREST, known: false };
}

/** What `tokens` cost at `at`, in micro-dollars. */
const tokenMicros = (at: Rates, tokens: Session.TokenCounts): number =>
  tokens.input * at.input +
  tokens.output * at.output +
  (tokens.cacheCreation - tokens.cacheCreation1h) * at.cacheWrite +
  tokens.cacheCreation1h * at.cacheWrite1h +
  tokens.cacheRead * at.cacheRead;

/**
 * What a turn's `use` cost, in micro-dollars, rounded up. A turn is many calls added up: what those with a long
 * prompt used is said apart, and is priced as such. Whether one ran in fast mode or in the US alone isn't known,
 * since Claude Code doesn't tell a plugin, so those are at the model's ordinary price.
 */
function costMicros(use: Session.TurnUse): number {
  const { price: listed } = priceOf(use.model);
  // The long part is in the whole: what it costs past the ordinary price is added.
  const more =
    use.long === undefined || listed.long === undefined
      ? 0
      : tokenMicros(listed.long.price, use.long) -
        tokenMicros(listed, use.long);
  return Math.ceil(tokenMicros(listed, use) + more);
}

/** What one call cost, in micro-dollars, rounded up: its tokens at the price of how it ran, and its web searches. */
function callMicros(call: Session.CallTokens): number {
  const { price: listed } = priceOf(call.model);
  const prompt = call.input + call.cacheCreation + call.cacheRead;
  const { long } = listed;
  const at = long !== undefined && prompt > long.over ? long.price : listed;
  // Tenths, so a whole number of micro-dollars stays one.
  const tenths = (call.fast ? FAST : 1) * (call.us ? US_ONLY_TENTHS : 10);
  return (
    Math.ceil((tokenMicros(at, call) * tenths) / 10) +
    call.searches * WEB_SEARCH
  );
}

export type { Price, Priced };
export { DEAREST, PRICES, USD, callMicros, costMicros, priceOf };
