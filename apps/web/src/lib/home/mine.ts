// Home for somebody who works with people and has no agents (githost#388): their own open pull requests, each
// with whose move it is, and the repositories they're in. What's ready for them (./ready.ts) comes before these.
//
// Bounds, in subrequests: 4, and only for a viewer with no agents, so never beside the orders: the merged reviews,
// whom and which repositories they name (none for none), and the merged repositories.

import * as ReadsClient from "@githost/repo/reads";
import { reviewsPage } from "../reviews/read";
import type { Services } from "../services/request";
import { pullsOf, type MyPull } from "./mine-words.ts";

/** How many of each Home shows: the rest are on Pull requests and Repositories. */
export const MINE_SHOWN = 5;

/** One of the repositories they're in, whoever pushed to it last. */
export interface MyRepo {
  readonly name: string;
  readonly description: string | null;
  /** Null before the first push. */
  readonly pushedAt: number | null;
}

export interface Mine {
  readonly pulls: readonly MyPull[];
  readonly morePulls: boolean;
  readonly repos: readonly MyRepo[];
  readonly moreRepos: boolean;
}

/** What somebody with no agents comes back to: see the bounds above. */
export async function readMine(s: Services, me: string): Promise<Mine> {
  const [reviews, repos] = await Promise.all([
    reviewsPage(s, {
      filter: "authored",
      state: "open",
      kind: "pull",
      repoId: null,
      q: null,
      cursor: null,
      limit: MINE_SHOWN,
    }),
    s.withSeal(async (on) => {
      const { reads } = await s.rest(on);
      s.budget.spend("repo reads repos");
      return ReadsClient.repos(reads, {
        sort: "pushed",
        cursor: null,
        limit: MINE_SHOWN,
      });
    }),
  ]);
  return {
    pulls: pullsOf(reviews.rows, me),
    morePulls: reviews.next !== null,
    repos: repos.repos.map((r) => ({
      name: `${r.ownerLogin}/${r.name}`,
      description:
        r.description === null || r.description.trim() === ""
          ? null
          : r.description.trim(),
      pushedAt: r.pushedAt,
    })),
    moreRepos: repos.cursor !== null,
  };
}
