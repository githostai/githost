// Where a merged pull request's change is now, for its own page (lib/went-out.ts): the deployments of the commit its merge
// made, and, where another has taken their place, whether that one has the change.
//
// Bounds, in subrequests: 2, and 1 for each different commit that may have it, at most PLACES_SHOWN.
//
// And, before the merge, where its newest commit has been put online (lib/site-before.ts): 1.
import { HttpError } from "@githost/lib/http-error";
import * as DeploymentsClient from "@githost/repo/deployments-client";
import type { Services } from "../services/request";
import { ApiError } from "../api";
import {
  mayHaveIt,
  stillThere,
  wentOut,
  type Standing,
  type WentOut,
} from "../went-out";
import { commitsToAsk, type SiteBefore, siteBefore } from "../site-before";
import { onRepo } from "./collab";
import { ENVIRONMENTS_LISTED } from "./deployments";

/** As many as are read: a commit put in one place again and again still shows where it stands in each other. */
const READ = 30;

/** Where the change is, place by place, and whether something here keeps the site itself online. */
export interface WhereItWent {
  readonly places: readonly WentOut[];
  /** Undefined where the reader may not see deployments, or they can't be read now. */
  readonly siteHere: boolean | undefined;
}

/** Where a merged change is. */
export async function readWentOut(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  merged: { readonly oid: string; readonly at: number },
): Promise<WhereItWent> {
  try {
    const [{ items }, places] = await Promise.all([
      onRepo(s, "repo deployments", (a) =>
        DeploymentsClient.listDeployments(a, repo.repoId, {
          sha: merged.oid,
          limit: READ,
        }),
      ),
      onRepo(s, "repo environments", (a) =>
        DeploymentsClient.listEnvironments(a, repo.repoId, {
          limit: ENVIRONMENTS_LISTED,
        }),
      ),
    ]);
    // The newest, where it's what stands there; else what still does.
    const standing = places.newest.flatMap((d, i): Standing[] => {
      const there = d?.state === "success" ? d : (places.standing[i] ?? null);
      return there === null ? [] : [there];
    });
    const own = wentOut(items);
    const maybe = mayHaveIt(own, standing, merged.at);
    const has = await whichHave(
      s,
      repo.full,
      merged.oid,
      maybe.map((d) => d.sha),
    );
    return {
      places: stillThere(own, maybe, (sha) => has.get(sha)),
      siteHere: standing.some((d) => d.production),
    };
  } catch (e) {
    if (e instanceof HttpError) return { places: [], siteHere: undefined };
    throw e;
  }
}

/**
 * Where `head`, an open pull request's newest commit, has been put online. `before` is the heads it took the place of,
 * latest first: one that was online is named and never linked. Undefined where nothing is known, the reader may not see
 * deployments, or they can't be read now.
 */
export async function readSiteBefore(
  s: Services,
  repoId: number,
  head: string,
  before: readonly string[],
): Promise<SiteBefore | undefined> {
  try {
    const { items } = await onRepo(s, "repo deployments", (a) =>
      DeploymentsClient.listDeployments(a, repoId, {
        commits: commitsToAsk(head, before),
        limit: READ,
      }),
    );
    return siteBefore(items, head);
  } catch (e) {
    if (e instanceof HttpError) return undefined;
    throw e;
  }
}

/** Which of `commits` have `oid` in their history; one that can't be told is left out. */
async function whichHave(
  s: Services,
  full: string,
  oid: string,
  commits: readonly string[],
): Promise<ReadonlyMap<string, boolean>> {
  const asked = [...new Set(commits)];
  if (asked.length === 0) return new Map();
  const code = await s.code();
  const told = await Promise.all(
    asked.map(async (head): Promise<readonly [string, boolean][]> => {
      if (head === oid) return [[head, true]];
      try {
        const c = await code.compare(full, { base: oid, head, files: false });
        return [[head, c.mergeBase === oid]];
      } catch (e) {
        // Too far apart to walk here, a commit that's gone, or githost can't read them now: the page doesn't wait on it.
        if (e instanceof ApiError || e instanceof HttpError) return [];
        throw e;
      }
    }),
  );
  return new Map(told.flat());
}
