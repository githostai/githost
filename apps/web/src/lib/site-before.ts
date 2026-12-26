// Where the newest commit of an open pull request has been put online, before anybody merges it (githost#1110): the
// address its site's own host, or a workflow, reported for exactly that commit. A site that has to be built can't be
// opened from its files, so this is how somebody sees it with its changes.
//
// A deployment is somebody's word. Anybody who may write to the repository can report one, the agent that did the work
// included, so each says who reported it and which site the link opens. Who reported it is whoever sent the newest status,
// which may not be whoever made the deployment. For a workflow's job it's the workflow: the pull request's own commit holds
// it, and naming whoever pressed Re-run would have them vouch for an address they never saw.
import type * as Deployments from "@githost/repo/deployments";
import { wentOut, type WentOut } from "./went-out.ts";

/** One place the newest commit went to. */
export interface Place extends Pick<
  WentOut,
  "environment" | "now" | "open" | "log"
> {
  /** The account that reported it, or the pull request's own workflow. Undefined while nobody has said how it stands. */
  readonly by: "workflow" | number | undefined;
  /** When it last said how it stands. */
  readonly at: number;
}

export interface SiteBefore {
  /** Where the newest commit went, those to open first. */
  readonly places: readonly Place[];
  /**
   * An earlier commit that was online, where the newest went nowhere: it's named, so that whoever opened it before knows
   * why it's gone, and never linked.
   */
  readonly earlier: string | undefined;
}

type Reported = Parameters<typeof wentOut>[0][number] &
  Pick<Deployments.Val, "sha" | "said" | "updatedAt">;

/** Earlier commits looked at, beside the newest: as many as one read takes (the repository's MAX_COMMITS). */
const EARLIER = 9;

/** The commits to ask about: `head`, and those it took the place of, the latest first. */
export const commitsToAsk = (
  head: string,
  before: readonly string[],
): readonly string[] => [
  head,
  ...[...new Set(before)].filter((c) => c !== head).slice(0, EARLIER),
];

/** Each place's newest, those to open first. */
function placesOf(deployed: readonly Reported[]): readonly Place[] {
  const newest = new Map<string, Reported>();
  for (const d of deployed) {
    const place = d.environment.toLowerCase();
    if (!newest.has(place)) newest.set(place, d);
  }
  return [...newest.values()]
    .flatMap((d): Place[] =>
      wentOut([d])
        // One that succeeded and gave no address: a job names an environment for its secrets too, and nothing went online.
        .filter((w) => w.now !== "live" || w.open !== undefined)
        .map(({ environment, now, open, log }) => ({
          environment,
          now,
          open,
          log,
          by: typeof d.said === "object" ? d.said.accountId : d.said,
          at: d.updatedAt,
        })),
    )
    .toSorted((a, b) => Number(b.now === "live") - Number(a.now === "live"));
}

/** What `deployed` (newest first, of any commits) says of `head`; undefined where there's nothing to say. */
export function siteBefore(
  deployed: readonly Reported[],
  head: string,
): SiteBefore | undefined {
  const places = placesOf(deployed.filter((d) => d.sha === head));
  if (places.length > 0) return { places, earlier: undefined };
  const earlier = deployed.find(
    (d) =>
      d.sha !== head &&
      (d.state === "success" || d.state === "inactive") &&
      wentOut([{ ...d, state: "success" }])[0]?.open !== undefined,
  )?.sha;
  return earlier === undefined ? undefined : { places, earlier };
}
