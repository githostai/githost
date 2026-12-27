// Where a change that landed is now, for its pull request's page and its commit's (lib/went-out.ts): the deployments of the commit its merge
// made, and, where another is there, whether that one has the change.
//
// Bounds, in subrequests: 2, and 1 for each different commit that may have it, at most PLACES_SHOWN.
//
// And, before the merge, where its newest commit has been put online (lib/site-before.ts): 1.
import { HttpError } from "@githost/lib/http-error";
import * as Deployments from "@githost/repo/deployments";
import * as DeploymentsClient from "@githost/repo/deployments-client";
import * as PullsClient from "@githost/repo/pulls-client";
import type { Services } from "../services/request";
import { ApiError } from "../api";
import { shortRef } from "../format";
import {
  type Finished,
  mayHaveIt,
  type Asked,
  type Landed,
  stillThere,
  wentOut,
  type Standing,
  type WentOut,
} from "../went-out";
import { commitsToAsk, type SiteBefore, siteBefore } from "../site-before";
import { onRepo } from "./collab";
import { readRepo } from "./read";
import { ENVIRONMENTS_LISTED } from "./deployments";

/** As many as are read: a commit put in one place again and again still shows where it stands in each other. */
const READ = 30;

/** Where the change is, place by place, and whether something here keeps the site itself online. */
export interface WhereItWent {
  readonly places: readonly WentOut[];
  /** Undefined where the reader may not see deployments, or they can't be read now. */
  readonly siteHere: boolean | undefined;
}

/** Where a change that landed is. */
export async function readWentOut(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  landed: Landed,
): Promise<WhereItWent> {
  try {
    const [{ items }, places] = await Promise.all([
      onRepo(s, "repo deployments", (a) =>
        DeploymentsClient.listDeployments(a, repo.repoId, {
          sha: landed.oid,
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
    const maybe = mayHaveIt(own, standing, landed);
    const has = await whichHave(s, repo.full, maybe);
    return {
      places: stillThere(own, maybe, landed, (a) => has.get(asKey(a))),
      siteHere: standing.some((d) => d.production),
    };
  } catch (e) {
    if (e instanceof HttpError) return { places: [], siteHere: undefined };
    throw e;
  }
}

/**
 * Where a piece of finished work is, for a page that has only its name. Nothing where it hasn't landed on the default
 * branch, or its repository has moved. Bounds: the repository (2), the pull request or the commit (1), and readWentOut's.
 */
export async function readFinished(
  s: Services,
  work: Finished,
): Promise<readonly WentOut[]> {
  const found = await readRepo(s, work.repo);
  if (found.moved) return [];
  const { repoId } = found;
  const { name: full, defaultBranch } = found.detail;
  if (defaultBranch === null) return [];
  const isDefault = (ref: string): boolean =>
    shortRef(ref) === shortRef(defaultBranch);
  const landed = await ("pull" in work
    ? mergedAs(s, repoId, work.pull, isDefault)
    : pushedAs(s, full, work.oid, isDefault));
  return landed === undefined
    ? []
    : (await readWentOut(s, { repoId, full }, landed)).places;
}

async function mergedAs(
  s: Services,
  repoId: number,
  number: number,
  isDefault: (ref: string) => boolean,
): Promise<Landed | undefined> {
  const pull = await onRepo(s, "repo pull", (a) =>
    PullsClient.get(a, repoId, number),
  );
  return pull.merged === null || !isDefault(pull.base.ref)
    ? undefined
    : {
        oid: pull.merged.oid,
        at: pull.merged.at,
        head: pull.head.oid,
        onDefault: pull.commitsGone === undefined,
      };
}

async function pushedAs(
  s: Services,
  full: string,
  oid: string,
  isDefault: (ref: string) => boolean,
): Promise<Landed | undefined> {
  const code = await s.code();
  const { oid: whole, pushedBy } = await code.commit(full, oid);
  return pushedBy === null || pushedBy.ref === null || !isDefault(pushedBy.ref)
    ? undefined
    : { oid: whole, head: whole, at: pushedBy.at, onDefault: true };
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

const asKey = ({ commit, there }: Asked): string => `${commit} ${there.sha}`;

/** Whether what's in each place has the commit looked for; one that can't be looked up is left out. */
async function whichHave(
  s: Services,
  full: string,
  asked: readonly Asked[],
): Promise<ReadonlyMap<string, Deployments.Has>> {
  const each = [...new Map(asked.map((a) => [asKey(a), a]))];
  if (each.length === 0) return new Map();
  const code = await s.code();
  const told = await Promise.all(
    each.map(
      async ([key, { commit, there }]): Promise<
        readonly [string, Deployments.Has][]
      > => {
        const head = there.sha;
        if (head === commit) return [[key, "has"]];
        try {
          const c = await code.compare(full, {
            base: commit,
            head,
            files: false,
          });
          return [[key, Deployments.has(commit, head, c.mergeBase)]];
        } catch (e) {
          // Too far apart to walk here, a commit that's gone, or githost can't read them now: the page doesn't wait on it.
          if (e instanceof ApiError || e instanceof HttpError) return [];
          throw e;
        }
      },
    ),
  );
  return new Map(told.flat());
}
