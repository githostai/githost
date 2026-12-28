// What a merged change's agent can be asked, so that the change goes online (lib/ask-online.ts): what put there what's
// there now, whether that can be started by hand, and what else would go out with it (githost#1136).
//
// Bounds, in subrequests: 6. The repository (2), what stands in its environments (1), the run that put it there (1), its
// workflow's file (1), and what the branch has that isn't there (1).
import { HttpError } from "@githost/lib/http-error";
import * as CiClient from "@githost/repo/ci-client";
import type * as Deployments from "@githost/repo/deployments";
import * as DeploymentsClient from "@githost/repo/deployments-client";
import { ApiError } from "../api";
import { askOnline, type OnlineAsked, type ToPutOnline } from "../ask-online";
import { manualInputs } from "../ci/read";
import { actionsPath, shortRef } from "../format";
import { goingAlong, type Along } from "../going-along";
import type { Services } from "../services/request";
import { onRepo } from "./collab";
import { ENVIRONMENTS_LISTED } from "./deployments";
import { readRepo } from "./read";

/** The merged change that isn't online. */
export interface Waiting {
  /** Its repository, "owner/name". */
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  /** The commit its merge made. */
  readonly commit: string;
}

export interface CanBeAsked extends OnlineAsked {
  /** The other changes that go online with it, the newest first. Undefined where that can't be told. */
  readonly others: readonly Along[] | undefined;
}

/** Undefined where asking wouldn't put it online, or the reader can't see that it would. */
export async function readAskOnline(
  s: Services,
  origin: string,
  change: Waiting,
): Promise<CanBeAsked | undefined> {
  const found = await readRepo(s, change.repo);
  if (found.moved || found.detail.defaultBranch === null) return undefined;
  const { repoId } = found;
  const full = found.detail.name;
  const branch = shortRef(found.detail.defaultBranch);
  const places = await onRepo(s, "repo environments", (a) =>
    DeploymentsClient.listEnvironments(a, repoId, {
      limit: ENVIRONMENTS_LISTED,
    }),
  );
  // What stands there: the newest that got there.
  const there = places.newest
    .map((d, i) => (d?.state === "success" ? d : (places.standing[i] ?? null)))
    .find((d) => d?.production === true);
  if (there === undefined || there === null) return undefined;
  const run = runOf(there, origin, full);
  if (run === undefined) return undefined;
  const [workflow, others] = await Promise.all([
    workflowOf(s, { repoId, full, branch, origin }, run),
    alongWith(s, full, there.sha, branch, change),
  ]);
  if (others === "gone") return undefined;
  const asked = askOnline({
    origin,
    repo: full,
    pull: { number: change.number, title: change.title },
    commit: change.commit,
    branch,
    environment: there.environment,
    workflow,
    site: /^https?:\/\//i.test(there.environmentUrl)
      ? there.environmentUrl
      : undefined,
    others: others?.map((o) => o.title),
  });
  return asked === undefined ? undefined : { ...asked, others };
}

/** The run that put `there` online, by the page its job reported: none where somebody recorded it from elsewhere. */
function runOf(
  there: Deployments.Val,
  origin: string,
  full: string,
): number | undefined {
  if (there.said !== "workflow" || !URL.canParse(there.logUrl))
    return undefined;
  const at = new URL(there.logUrl);
  const [, repo, id] =
    /^\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/|$)/.exec(at.pathname) ?? [];
  return at.origin === origin && repo?.toLowerCase() === full.toLowerCase()
    ? Number(id)
    : undefined;
}

/** The workflow of `runId`, and whether it's started by hand with nothing to fill in. */
async function workflowOf(
  s: Services,
  repo: {
    readonly repoId: number;
    readonly full: string;
    readonly branch: string;
    readonly origin: string;
  },
  runId: number,
): Promise<ToPutOnline["workflow"]> {
  const run = await onRepo(s, "repo ci run", (a) =>
    CiClient.getRun(a, repo.repoId, runId),
  );
  const inputs = await manualInputs(
    s,
    repo.full,
    repo.branch,
    run.workflowPath,
  );
  return {
    file: run.workflowPath.slice(run.workflowPath.lastIndexOf("/") + 1),
    page: repo.origin + actionsPath(repo.full, { workflow: run.workflowId }),
    byHand:
      run.workflowState === "active" &&
      inputs !== null &&
      !inputs.some((i) => i.required && i.default === ""),
  };
}

async function alongWith(
  s: Services,
  full: string,
  online: string,
  branch: string,
  change: Waiting,
): Promise<ReturnType<typeof goingAlong>> {
  const code = await s.code();
  try {
    const c = await code.compare(full, {
      base: online,
      head: branch,
      files: false,
    });
    return goingAlong(c.commits, c.totalCommits, c.head, change);
  } catch (e) {
    // Too far apart to walk here, or githost can't read them now: it can still be asked for.
    if (e instanceof ApiError || e instanceof HttpError) return undefined;
    throw e;
  }
}
