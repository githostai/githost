// Whether a merged change is on its website yet (githost#1056): what became of the deployments of the commit its merge
// made, each place once, and whether what's there now has it, since the next merge's deployment takes its place and
// brings it along. Only what githost has a record of: with none, the page says nothing.
import type * as Deployments from "@githost/repo/deployments";

/** Where it stands in one place. */
export interface WentOut {
  readonly environment: string;
  /**
   * `live`: it's what's there, or in it. `over`: it was there, and what's there now is without it, or nothing is.
   * `replaced`: it was there, and nobody can say whether what's there now has it.
   */
  readonly now: "waits" | "going" | "live" | "failed" | "over" | "replaced";
  /** Where to open it, only while it's what's there. */
  readonly open: { readonly href: string; readonly host: string } | undefined;
  /** What the deployment wrote as it went, where it said. */
  readonly log: string | undefined;
  /** When its deployment began. */
  readonly at: number;
}

type Deployed = Pick<
  Deployments.Val,
  | "environment"
  | "state"
  | "environmentUrl"
  | "logUrl"
  | "production"
  | "createdAt"
>;

/** What stands in a place now. */
export type Standing = Pick<
  Deployments.Val,
  | "environment"
  | "sha"
  | "environmentUrl"
  | "logUrl"
  | "production"
  | "createdAt"
>;

/** Places the card names; the rest are counted, and the Deployments page has them. */
export const PLACES_SHOWN = 3;

const NOW: Record<Deployments.State, WentOut["now"]> = {
  queued: "waits",
  pending: "waits",
  in_progress: "going",
  success: "live",
  failure: "failed",
  error: "failed",
  inactive: "over",
};

/** Only a web address links: a status's address is whatever its writer sent. */
const web = (url: string): URL | undefined =>
  /^https?:\/\//i.test(url) && URL.canParse(url) ? new URL(url) : undefined;

/** " on logs.example", for a link to what a deployment wrote anywhere but here: that address is its reporter's word too. */
export function onSite(href: string, origin: string): string {
  const at = new URL(href);
  return at.origin === origin ? "" : ` on ${at.host}`;
}

const opens = (url: string): WentOut["open"] => {
  const at = web(url);
  return at === undefined ? undefined : { href: at.href, host: at.host };
};

const liveIn = (d: Standing): WentOut => ({
  environment: d.environment,
  now: "live",
  open: opens(d.environmentUrl),
  log: web(d.logUrl)?.href,
  at: d.createdAt,
});

/** Each place's newest of `deployed` (newest first), production's first. */
export function wentOut(deployed: readonly Deployed[]): readonly WentOut[] {
  const newest = new Map<string, Deployed>();
  for (const d of deployed) {
    const place = d.environment.toLowerCase();
    if (!newest.has(place)) newest.set(place, d);
  }
  return [...newest.values()]
    .toSorted((a, b) => Number(b.production) - Number(a.production))
    .map((d) => {
      const now = d.state === undefined ? "waits" : NOW[d.state];
      return {
        environment: d.environment,
        now,
        open: now === "live" ? opens(d.environmentUrl) : undefined,
        log: web(d.logUrl)?.href,
        at: d.createdAt,
      };
    });
}

const placeOf = (d: { readonly environment: string }): string =>
  d.environment.toLowerCase();

/**
 * What stands in a place and may have the change, though the change's own deployment doesn't say it's live there: it was
 * replaced, or it failed and a later one didn't, or the next merge went out with it. The last is said of production
 * alone: any preview begun since has the change too, and isn't where it went. As many as the card names.
 */
export function mayHaveIt(
  own: readonly WentOut[],
  standing: readonly Standing[],
  mergedAt: number,
): readonly Standing[] {
  const mine = new Map(own.map((w) => [placeOf(w), w.now]));
  return standing
    .filter((d) => {
      const now = mine.get(placeOf(d));
      return now === "over"
        ? true
        : (now === "failed" || (now === undefined && d.production)) &&
            d.createdAt >= mergedAt;
    })
    .toSorted((a, b) => Number(b.production) - Number(a.production))
    .slice(0, PLACES_SHOWN);
}

/**
 * Each place as it stands, once it's known which of `maybe` have the change: `has` answers for a commit, undefined where
 * nobody can say.
 */
export function stillThere(
  own: readonly WentOut[],
  maybe: readonly Standing[],
  has: (sha: string) => boolean | undefined,
): readonly WentOut[] {
  const there = new Map(maybe.map((d) => [placeOf(d), d]));
  const asIs = (w: WentOut): WentOut => {
    const d = there.get(placeOf(w));
    if (d === undefined) return w;
    const it = has(d.sha);
    if (it === true) return liveIn(d);
    return it === undefined && w.now === "over" ? { ...w, now: "replaced" } : w;
  };
  const mine = new Set(own.map(placeOf));
  const along = maybe.filter(
    (d) => !mine.has(placeOf(d)) && has(d.sha) === true,
  );
  return [...along.map(liveIn), ...own.map(asIs)];
}
