// Whether a merged change is on its website yet (githost#1056): what became of the deployments of the commit its merge
// made, each place once, and whether what's there now has it, since the next merge's deployment takes its place and
// brings it along. Only what githost has a record of: with none, the page says nothing. Where production has a record and
// the change isn't in it, the page says that githost hasn't seen it go out, never that it isn't out (githost#1136): it may
// have been put there by hand, or as a copy.
import type * as Deployments from "@githost/repo/deployments";
import { shortRef } from "./format.ts";

/** Where it stands in one place. */
export interface WentOut {
  readonly environment: string;
  /**
   * `live`: it's what's there, or in it: its commit is, which a later one may have changed again, so no page says that
   * visitors see it (githost#1136). `over`: it was there, and what's there now is without it, or nothing is.
   * `replaced`: it was there, and nobody can say whether what's there now has it. `unseen`: githost saw something else go
   * out there last, from before this. `unsure`: something went out there since, and nobody can say whether it has this.
   */
  readonly now:
    | "waits"
    | "going"
    | "live"
    | "failed"
    | "over"
    | "replaced"
    | "unseen"
    | "unsure";
  /** Where to open it, only while it's what's there. */
  readonly open: { readonly href: string; readonly host: string } | undefined;
  /** For `unseen` and `unsure`: the website that's there, to look at for oneself. */
  readonly site?: WentOut["open"];
  /** What the deployment wrote as it went, where it said. */
  readonly log: string | undefined;
  /** When its deployment began; for `unseen`, `unsure` and `along`, the one that's there. */
  readonly at: number;
  /** For `live`: it's there with a later deployment than its own, so when it first went out isn't known. */
  readonly along?: true | undefined;
  /** For `unseen` and `unsure`: who put there what's there, whom to ask; undefined where that isn't known. */
  readonly by?: "workflow" | number | undefined;
  /** For those two: the branch or tag it was put there from, where its deployment says one. */
  readonly from?: string | undefined;
  /** For `unseen`: what's there is from before the change on the same branch, so the change certainly isn't in it. */
  readonly without?: true | undefined;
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
  | "ref"
  | "said"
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
  along: true,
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

/** How long after a change landed it's taken to be on its way: many sites go out by themselves some minutes after a merge. */
const ON_ITS_WAY_MS = 30 * 60_000;

/** Whether githost hasn't seen a change that landed at `at` anywhere, long enough since for somebody to want it put online. */
export const stillNotSeen = (
  places: readonly Pick<WentOut, "now">[],
  at: number,
  now: number,
): boolean =>
  places.length > 0 &&
  places.every((p) => p.now === "unseen" || p.now === "unsure") &&
  now - at >= ON_ITS_WAY_MS;

/** Who put there what's there, for whoever names them. */
export const broughtBy = (places: readonly WentOut[]): readonly number[] =>
  places.flatMap((p) => (typeof p.by === "number" ? [p.by] : []));

const placeOf = (d: { readonly environment: string }): string =>
  d.environment.toLowerCase();

/** A change that was put on a branch. */
export interface Landed {
  /** The commit that did, and when. */
  readonly oid: string;
  readonly at: number;
  /** The change's own newest commit before that: some put it in production first, and merge it once it's fine there. */
  readonly head: string;
  /** Whether that's the default branch: one merged into another isn't expected to go out yet. */
  readonly onDefault: boolean;
}

/** What stands in a place, and the commit to look for in it. */
export interface Asked {
  readonly there: Standing;
  readonly commit: string;
}

/**
 * What stands in a place and may have the change, though the change's own deployment doesn't say it's live there: it was
 * replaced, or it failed and a later one didn't, or the next merge went out with it. The last is said of production
 * alone: any preview begun since has the change too, and isn't where it went. As many as the card names.
 */
export function mayHaveIt(
  own: readonly WentOut[],
  standing: readonly Standing[],
  landed: Landed,
): readonly Asked[] {
  const mine = new Map(own.map((w) => [placeOf(w), w.now]));
  return standing
    .filter((d) => {
      const now = mine.get(placeOf(d));
      return now === undefined
        ? d.production
        : now === "over" || (now === "failed" && d.createdAt >= landed.at);
    })
    .toSorted((a, b) => Number(b.production) - Number(a.production))
    .slice(0, PLACES_SHOWN)
    .map((there) => ({
      there,
      commit:
        !mine.has(placeOf(there)) && there.createdAt < landed.at
          ? landed.head
          : landed.oid,
    }));
}

/**
 * Each place as it stands, once it's known which of `maybe` have the change: `has` answers for one, undefined where it
 * couldn't be looked up.
 */
export function stillThere(
  own: readonly WentOut[],
  maybe: readonly Asked[],
  landed: Pick<Landed, "at" | "onDefault">,
  has: (asked: Asked) => Deployments.Has | undefined,
): readonly WentOut[] {
  const there = new Map(maybe.map((a) => [placeOf(a.there), a]));
  const asIs = (w: WentOut): WentOut => {
    const a = there.get(placeOf(w));
    if (a === undefined) return w;
    const it = has(a);
    if (it === "has") return liveIn(a.there);
    return it !== "before" && w.now === "over" ? { ...w, now: "replaced" } : w;
  };
  const mine = new Set(own.map(placeOf));
  const other = maybe.flatMap((a): WentOut[] => {
    if (mine.has(placeOf(a.there))) return [];
    const it = has(a);
    if (it === "has") return [liveIn(a.there)];
    if (it === undefined || !landed.onDefault) return [];
    const { environment, createdAt, ref, sha, said } = a.there;
    return [
      {
        environment,
        now: it === "parted" && createdAt >= landed.at ? "unsure" : "unseen",
        open: undefined,
        site: opens(a.there.environmentUrl),
        log: web(a.there.logUrl)?.href,
        at: createdAt,
        by: typeof said === "object" ? said.accountId : said,
        from: ref === sha ? undefined : shortRef(ref),
        ...(it === "before" ? { without: true as const } : {}),
      },
    ];
  });
  return [...other, ...own.map(asIs)];
}

/** What finished a piece of work: a merged pull request, or a commit on the default branch. */
export type Finished =
  | { readonly repo: string; readonly pull: number }
  | { readonly repo: string; readonly oid: string };

/** Where a change is, in a few words for a row of a list. */
export interface InShort {
  readonly words: string;
  /** Where to open it, while it's what's there. */
  readonly open?: WentOut["open"];
  /** Nobody has it yet, so there's something the reader may do, which the change's own page says. */
  readonly leftToDo?: true;
}

/** For a row whose work githost has no record of putting anywhere. */
export const CANT_TELL = "githost can't tell whether it's online";

/** " on staging", for a place that isn't the one everybody means by online. */
const onPlace = (environment: string): string =>
  environment.toLowerCase() === "production" ? "" : ` on ${environment}`;

/**
 * Whether a change is online, for a list of finished work: production first, and any other place only where production has
 * nothing. It says so both ways, since a row that spoke only of what hasn't gone out would leave the others to be taken for
 * online (githost#1154). Undefined where githost has no record of it.
 */
export function inShort(places: readonly WentOut[]): InShort | undefined {
  const [first] = places;
  if (first === undefined) return undefined;
  const on = onPlace(first.environment);
  const words: Record<WentOut["now"], string> = {
    live: `it went online${on}`,
    going: `going online${on} now`,
    waits: `waiting to go online${on}`,
    failed: `not online${on}: putting it there failed`,
    unseen: `githost hasn't seen it go online${on}`,
    unsure: `githost can't tell whether it's online${on}`,
    replaced: `it went online${on}, and something else has since`,
    over: `it was online${on}, and isn't now`,
  };
  return {
    words: words[first.now],
    ...(first.open === undefined ? {} : { open: first.open }),
    ...(first.now === "unseen" || first.now === "failed"
      ? { leftToDo: true as const }
      : {}),
  };
}
