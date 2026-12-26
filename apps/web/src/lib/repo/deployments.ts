// The deployments pages' reads on repo's deployments client: the environments, each with its newest
// deployment, and one environment's deployments newest first (GitHub's activity log), each with its
// creator named.
//
// Bounds, in subrequests, after the repository (2):
// - readEnvironments: the environments with their newest deployments (1), then the people (1) and, for at most COUNTED
//   production environments, how far the default branch is past what's there (1 each): 5.
// - readActivity: the page (1), then the people (1): 2.

import * as DeploymentsClient from "@githost/repo/deployments-client";
import type * as Deployments from "@githost/repo/deployments";
import { HttpError } from "@githost/lib/http-error";
import { ApiError, type Kind } from "../api";
import { shortRef } from "../format";
import type { Services } from "../services/request";
import { onRepo, people, type People } from "./collab";
import type { FoundRepo } from "./page";

/** Environments the page lists: GitHub's own most, a repository's whole list in practice. */
export const ENVIRONMENTS_LISTED = 100;
/** Deployments an activity page lists. */
export const DEPLOYMENTS_LISTED = 20;

/** A deployment's state as the pages label it: its newest status's, `destroyed` for a transient one made inactive, `none` before any. */
export type ShownState = Deployments.State | "destroyed" | "none";

/** A deployment as the pages draw it. */
export interface DeploymentRow {
  readonly id: number;
  readonly sha: string;
  /** The branch or tag it was asked for by; "" when that was the commit's own id, which `sha` shows. */
  readonly ref: string;
  readonly task: string;
  readonly environment: string;
  readonly description: string;
  readonly state: ShownState;
  /** Its newest status's words; "" when it said none. */
  readonly statusDescription: string;
  /** Where it's served, and where its log is; "" when not said. */
  readonly environmentUrl: string;
  readonly logUrl: string;
  readonly creator: { readonly login: string; readonly kind: Kind };
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** An environment with its newest deployment (null before any). */
export interface EnvironmentRow {
  readonly name: string;
  readonly newest: DeploymentRow | null;
  /** What's still there, where the newest didn't succeed; null elsewhere, or when nothing is. */
  readonly standing: DeploymentRow | null;
  /**
   * How many of the default branch's commits aren't in what's there now, for production (githost#1136). It's said of that
   * deployment, by git's history: a copy of one may be in it. Undefined elsewhere, or where they can't be compared now.
   */
  readonly without: number | undefined;
}

const shownState = (d: Deployments.Val): ShownState =>
  d.state === undefined
    ? "none"
    : d.state === "inactive" && d.transient
      ? "destroyed"
      : d.state;

/** Only web addresses link: a status's URL is whatever its writer sent. */
export const webLink = (url: string): string | undefined =>
  /^https?:\/\//i.test(url) ? url : undefined;

/**
 * Where a deployment can still be seen: its address, until another takes its place there or it's
 * taken down, when the address leads to something else or nothing. Its log stays.
 */
export const servedAt = (d: DeploymentRow): string | undefined =>
  d.state === "inactive" || d.state === "destroyed"
    ? undefined
    : webLink(d.environmentUrl);

function rowOf(d: Deployments.Val, who: People): DeploymentRow {
  const creator = who(d.creator.accountId);
  return {
    id: d.deploymentId,
    sha: d.sha,
    ref: d.ref === d.sha ? "" : d.ref,
    task: d.task,
    environment: d.environment,
    description: d.description,
    state: shownState(d),
    statusDescription: d.statusDescription,
    environmentUrl: d.environmentUrl,
    logUrl: d.logUrl,
    creator: {
      login: creator.login,
      kind: creator.type === "Bot" ? "agent" : "user",
    },
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

/** Production environments whose distance from the default branch the page works out, one read each. */
const COUNTED = 3;

/** How many of `branch`'s commits `sha` is without. */
async function commitsWithout(
  s: Services,
  repo: string,
  sha: string,
  branch: string,
): Promise<number | undefined> {
  const code = await s.code();
  try {
    const c = await code.compare(repo, {
      base: sha,
      head: shortRef(branch),
      files: false,
    });
    return c.aheadBy;
  } catch (e) {
    // Too far apart to walk here, a commit that's gone, or githost can't read them now: the rest of the page is still so.
    if (e instanceof ApiError || e instanceof HttpError) return undefined;
    throw e;
  }
}

/** The repository's environments by name, each with its newest deployment, and how many there are. */
export async function readEnvironments(
  s: Services,
  found: FoundRepo,
): Promise<{
  readonly items: readonly EnvironmentRow[];
  readonly total: number;
}> {
  const list = await onRepo(s, "repo environments", (a) =>
    DeploymentsClient.listEnvironments(a, found.repoId, {
      limit: ENVIRONMENTS_LISTED,
    }),
  );
  const newest = list.items.map((_e, i) => list.newest[i] ?? null);
  const branch = found.detail.defaultBranch;
  const there = newest
    .map((d, i) =>
      d?.state === "success" ? d : (list.standing[i] ?? undefined),
    )
    .filter((d) => d?.production === true)
    .slice(0, COUNTED)
    .flatMap((d) => d ?? []);
  const [who, without] = await Promise.all([
    people(
      s,
      [...newest, ...list.standing].flatMap((d) =>
        d === null ? [] : [d.creator.accountId],
      ),
    ),
    Promise.all(
      branch === null
        ? []
        : there.map(
            async (d) =>
              [
                d.deploymentId,
                await commitsWithout(s, found.detail.name, d.sha, branch),
              ] as const,
          ),
    ).then((each) => new Map(each)),
  ]);
  return {
    items: list.items.map((e, i) => {
      const d = newest[i] ?? null;
      const stands = list.standing[i] ?? null;
      return {
        name: e.name,
        newest: d === null ? null : rowOf(d, who),
        standing: stands === null ? null : rowOf(stands, who),
        without: without.get((stands ?? d)?.deploymentId ?? 0),
      };
    }),
    total: list.total,
  };
}

/**
 * Deployments newest first, to `environment` when given, below deployment id `before` (a previous
 * page's `next`).
 */
export async function readActivity(
  s: Services,
  found: FoundRepo,
  environment: string | undefined,
  before: string | null,
): Promise<{
  readonly items: readonly DeploymentRow[];
  readonly next: string | null;
}> {
  const b = Number(before);
  const page = await onRepo(s, "repo deployments", (a) =>
    DeploymentsClient.listDeployments(a, found.repoId, {
      environment,
      before: Number.isSafeInteger(b) && b > 0 ? b : undefined,
      limit: DEPLOYMENTS_LISTED,
    }),
  );
  const who = await people(
    s,
    page.items.map((d) => d.creator.accountId),
  );
  return { items: page.items.map((d) => rowOf(d, who)), next: page.next };
}
