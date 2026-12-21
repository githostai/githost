// What a stranger's address may do in a minute, counted in one place: the address's own object
// (address-domain.ts), which every one of its requests reaches wherever it's served.

/** Which count a request is charged to: each is the address's own, apart from the others. */
type AddressLimiter = "AnonLimiter" | "PageLimiter" | "RawLimiter";

/** The window every limit is counted over, ms. */
const PERIOD_MS = 60_000;

/** Each count's most in a minute. */
const LIMITS: Readonly<Record<AddressLimiter, number>> = {
  // Cookies that don't verify, a token a download presents that auth refuses, and archives and
  // release downloads: what a script fetches, not what a reader reads.
  AnonLimiter: 60,
  // A stranger's page views: a repository's pages, profiles, Projects and the sign-in pages, read
  // signed out. Phones on a carrier's network, an office or a classroom put many readers behind one
  // address, and at 60 a minute a dozen of them reading a public Agents tab together were turned
  // away. Most of these pages are kept at the edge, which charges nothing. Signed in, a reader has
  // a limit of their own.
  PageLimiter: 600,
  // A stranger's raw files: the images a README or a Markdown file embeds load through `raw`,
  // about ten on a well-illustrated page, so charging them as page views turned a stranger away
  // after five or six pages. Ten for each page view the anonymous limit allows.
  RawLimiter: 600,
};

/** One count's minute: when it began, what it holds, and what the minute before it held. */
interface Window {
  readonly start: number;
  readonly count: number;
  readonly previous: number;
}

/**
 * One request charged at `now` against `limit`: whether it's under, and the window after. The
 * minute before counts for the part of it still within the last 60 seconds, so a client can't
 * spend a limit at the end of one minute and again at the start of the next. A refused request
 * isn't counted, so an address that keeps asking is refused only while it's over.
 */
function charge(
  window: Window | undefined,
  limit: number,
  now: number,
): { readonly ok: boolean; readonly window: Window } {
  const start = Math.floor(now / PERIOD_MS) * PERIOD_MS;
  const current: Window =
    window !== undefined && window.start === start
      ? window
      : {
          start,
          count: 0,
          previous:
            window !== undefined && window.start === start - PERIOD_MS
              ? window.count
              : 0,
        };
  const held =
    current.previous * (1 - (now - start) / PERIOD_MS) + current.count;
  if (held >= limit) return { ok: false, window: current };
  return { ok: true, window: { ...current, count: current.count + 1 } };
}

/**
 * AddressDomain's namespace as its callers bind it: one object per address (lib's addressKey), and
 * its one call, over RPC (address-domain.ts).
 */
interface AddressNamespace {
  getByName(address: string): {
    charge(limiter: AddressLimiter): Promise<boolean>;
  };
}

export type { AddressLimiter, AddressNamespace, Window };
export { LIMITS, PERIOD_MS, charge };
