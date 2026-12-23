// What one address, credential or account may do in a period, counted in one place: its own object,
// auth's LimitDomain, which every request charged to it reaches wherever it's served. Every front
// charges through `limitOn` (shed.ts, and web's identity), naming a limit and a key.

/** Each limit, by the name it has always had. */
type LimitName =
  | "AnonLimiter"
  | "SignInLimiter"
  | "PageLimiter"
  | "RawLimiter"
  | "VerifyLimiter"
  | "NowLimiter"
  | "GitLimiter"
  | "GitStartLimiter"
  | "CredentialLimiter"
  | "GithubAppLimiter"
  | "GithubCopyLimiter";

/** A limit: the most a key may be charged in a period of `periodMs`. */
interface Limit {
  readonly limit: number;
  readonly periodMs: number;
}

const LIMITS: Readonly<Record<LimitName, Limit>> = {
  // An address's anonymous calls: the API's, cookies and credentials that don't verify, a token a
  // download presents that auth refuses, and archives and release downloads. 60 a minute, where
  // GitHub allows 60 an hour.
  AnonLimiter: { limit: 60, periodMs: 60_000 },
  // An address's steps of signing in, whether they work or not, and the other public endpoints auth
  // serves: gh's device flow, an OAuth client's request, Stripe's events. A sign-in takes two or three, and an
  // office or a phone network shares an address, so it's as many as a stranger's page views. Counted apart
  // from the API's anonymous calls, so a script making those can't keep the people beside it from signing in.
  // The shortest thing to guess here is gh's short code: 20^8 of them,
  // each living 15 minutes, so 9,000 guesses at most from one address, about 1 in 2.8 million for each
  // live code. A right guess lets the guesser deny that gh, or sign it in as themselves, never as its
  // owner. Everything else here is 32 random bytes, or a setup's claim code of at least 32 characters.
  SignInLimiter: { limit: 600, periodMs: 60_000 },
  // A stranger's page views: a repository's pages, profiles, Projects and the sign-in pages, read
  // signed out. Phones on a carrier's network, an office or a classroom put many readers behind one
  // address, and at 60 a minute a dozen of them reading a public Agents tab together were turned
  // away. Most of these pages are kept at the edge, which charges nothing. Signed in, a reader has
  // a limit of their own.
  PageLimiter: { limit: 600, periodMs: 60_000 },
  // A stranger's raw files: the images a README or a Markdown file embeds load through `raw`,
  // about ten on a well-illustrated page. Ten for each page view the anonymous limit allows.
  RawLimiter: { limit: 600, periodMs: 60_000 },
  // Credentials checked from one address before any isolate has a seal for them: forty agents of
  // one owner starting together behind one address (a box, a CI runner, a NAT) each miss once in
  // every isolate they reach, so 1,000 a minute fits a fleet, and a flood of random credentials
  // from one address still costs auth no more than 1,000 of its cheapest refusals a minute.
  VerifyLimiter: { limit: 1_000, periodMs: 60_000 },
  // Signed-out reads of Agents pages from one address: an open page asks every 10 seconds, so 50
  // people behind one address make 300 a minute; twice that leaves room for opening and paging.
  NowLimiter: { limit: 600, periodMs: 60_000 },
  // Anonymous git's POSTs from one address, far looser than the API's, so clones and CI fetches
  // never spend its API calls or page views.
  GitLimiter: { limit: 900, periodMs: 10_000 },
  // Anonymous git's conversations begun (GET info/refs) from one address.
  GitStartLimiter: { limit: 300, periodMs: 10_000 },
  // A verified credential's own requests, an account's device-code attempts, and the instance's
  // backup and restore: the shed in front of the objects, with the exact limits counted behind it
  // (auth's meter).
  CredentialLimiter: { limit: 500, periodMs: 10_000 },
  // What githost asks GitHub as its own app, all copies of public repositories together
  // (auth's github-page-ops.ts). GitHub answers an app 5,000 an hour, and may ban one that goes on past
  // that. It's the app people sign in with, so the last 1,000 are left alone.
  GithubAppLimiter: { limit: 4_000, periodMs: 3_600_000 },
  // One account's share of those, however many copies it has going: so a repository with thousands of
  // pull requests, each a request, leaves room for others.
  GithubCopyLimiter: { limit: 1_000, periodMs: 3_600_000 },
};

/** One limit's period: when it began, what it holds, and what the period before it held. */
interface Window {
  readonly start: number;
  readonly count: number;
  readonly previous: number;
}

/**
 * One request charged at `now` against `limit`: whether it's under, and the window after. The
 * period before counts for the part of it still within the last period, so a client can't spend a
 * limit at the end of one period and again at the start of the next. A refused request isn't
 * counted, so a key that keeps asking is refused only while it's over.
 */
function charge(
  window: Window | undefined,
  limit: Limit,
  now: number,
): { readonly ok: boolean; readonly window: Window } {
  const start = Math.floor(now / limit.periodMs) * limit.periodMs;
  const current: Window =
    window !== undefined && window.start === start
      ? window
      : {
          start,
          count: 0,
          previous:
            window !== undefined && window.start === start - limit.periodMs
              ? window.count
              : 0,
        };
  const held =
    current.previous * (1 - (now - start) / limit.periodMs) + current.count;
  if (held >= limit.limit) return { ok: false, window: current };
  return { ok: true, window: { ...current, count: current.count + 1 } };
}

/**
 * LimitDomain's namespace as the fronts bind it: one object per key (an address as addressKey
 * names it, with its limit's prefix where one has its own, a credential's seal key, an account's
 * codes), and its one call, over RPC (auth's limit/limit-domain.ts).
 */
interface LimitNamespace {
  getByName(key: string): {
    charge(limit: LimitName): Promise<boolean>;
  };
}

/** A limiter as the fronts call it: whether `key` is still under. */
interface Limiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** `name`, counted on each key's own object: one call per charged request. */
function limitOn(limits: LimitNamespace, name: LimitName): Limiter {
  return {
    limit: async ({ key }) => ({
      success: await limits.getByName(key).charge(name),
    }),
  };
}

/**
 * A namespace whose limits are each answered by a limiter of its own, `otherwise` for the rest:
 * limitOn's inverse, which is how a front's tests stand in for LimitDomain.
 */
function limitsOf(
  limiters: Partial<Record<LimitName, Limiter>>,
  otherwise: Limiter,
): LimitNamespace {
  return {
    getByName: (key) => ({
      charge: async (name) =>
        (await (limiters[name] ?? otherwise).limit({ key })).success,
    }),
  };
}

export type { Limit, LimitName, LimitNamespace, Limiter, Window };
export { LIMITS, charge, limitOn, limitsOf };
