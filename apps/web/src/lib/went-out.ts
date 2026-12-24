// Whether a merged change is on its website yet (githost#1056): what became of the deployments of the commit its merge
// made, each place once. Only what githost has a record of: with none, the page says nothing.
import type * as Deployments from "@githost/repo/deployments";

/** Where it stands in one place. */
export interface WentOut {
  readonly environment: string;
  /** `over`: it was there, and something else is now, or nothing. */
  readonly now: "waits" | "going" | "live" | "failed" | "over";
  /** Where to open it, only while it's what's there. */
  readonly open: { readonly href: string; readonly host: string } | undefined;
  /** What the deployment wrote as it went, where it said. */
  readonly log: string | undefined;
}

type Deployed = Pick<
  Deployments.Val,
  "environment" | "state" | "environmentUrl" | "logUrl" | "production"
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
      const at = now === "live" ? web(d.environmentUrl) : undefined;
      return {
        environment: d.environment,
        now,
        open: at === undefined ? undefined : { href: at.href, host: at.host },
        log: web(d.logUrl)?.href,
      };
    });
}
