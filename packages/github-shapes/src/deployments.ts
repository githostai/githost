// GitHub's deployment, deployment status and environment JSON (REST's /deployments and
// /environments), from Repo's own values (apps/repo's Deployments types).
import { repoHtmlUrl } from "./repos.ts";
import { teamShape, type Team } from "./orgs.ts";
import { iso } from "./time.ts";
import { simpleUser } from "./users.ts";
import type { Shaping } from "./people.ts";

/** GitHub's deployment status states. */
type DeploymentState =
  | "error"
  | "failure"
  | "inactive"
  | "in_progress"
  | "queued"
  | "pending"
  | "success";

/** The parts of Repo's Deployments.Val the deployment shape reads. */
export interface DeploymentFacts {
  readonly deploymentId: number;
  readonly sha: string;
  readonly ref: string;
  readonly task: string;
  readonly payload: string | Readonly<Record<string, unknown>>;
  readonly environment: string;
  readonly originalEnvironment: string;
  readonly description: string;
  readonly creator: { readonly accountId: number };
  readonly transient: boolean;
  readonly production: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** The parts of Repo's Deployments.StatusVal the status shape reads. */
export interface DeploymentStatusFacts {
  readonly deploymentId: number;
  readonly statusId: number;
  readonly state: DeploymentState;
  readonly description: string;
  readonly environment: string;
  readonly targetUrl: string;
  readonly logUrl: string;
  readonly environmentUrl: string;
  readonly creator: { readonly accountId: number };
  readonly createdAt: number;
}

/** The parts of Repo's Deployments.EnvironmentVal the environment shape reads. */
export interface EnvironmentFacts {
  readonly environmentId: number;
  readonly name: string;
  readonly rules: {
    readonly waitMinutes: number;
    readonly preventSelfReview: boolean;
    readonly reviewers: readonly ReviewerFacts[];
    readonly refs:
      | "protected"
      | { readonly policies: readonly RefPolicyFacts[] }
      | null;
  };
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Someone who may approve what deploys to an environment. */
export interface ReviewerFacts {
  readonly kind: "account" | "team";
  readonly id: number;
}

/** A name or pattern of the branches or tags that may deploy to an environment. */
export interface RefPolicyFacts {
  readonly id: number;
  readonly name: string;
  readonly type: "branch" | "tag";
}

/** An approval or a rejection of a job that waited at an environment. */
export interface ReviewFacts {
  readonly jobId: number;
  readonly environmentId: number;
  readonly environment: string;
  readonly by: { readonly accountId: number } | null;
  readonly state: string;
  readonly note: string;
  readonly decidedAt: number | null;
}

/** What an environment's shape needs beside its facts: the owner's id, and its teams the caller sees. */
export interface ReviewersSeen {
  readonly ownerId: number;
  readonly teams: ReadonlyMap<number, Team>;
}

/** GitHub's REST node_id: a deployment `DE_`, a status `DES_`, an environment `EN_`, base64. */
const restNode = (prefix: "DE" | "DES" | "EN", id: number): string =>
  btoa(prefix + "_" + id);

const apiOf = (s: Shaping): string =>
  s.origin + "/api/v3/repos/" + s.repo.owner + "/" + s.repo.name;

const deploymentUrl = (s: Shaping, deploymentId: number): string =>
  apiOf(s) + "/deployments/" + deploymentId;

export function deploymentShape(s: Shaping, d: DeploymentFacts) {
  const url = deploymentUrl(s, d.deploymentId);
  return {
    url,
    id: d.deploymentId,
    node_id: restNode("DE", d.deploymentId),
    sha: d.sha,
    ref: d.ref,
    task: d.task,
    payload: d.payload,
    original_environment: d.originalEnvironment,
    environment: d.environment,
    description: d.description,
    creator: simpleUser(s.origin, s.people(d.creator.accountId)),
    created_at: iso(d.createdAt),
    updated_at: iso(d.updatedAt),
    statuses_url: url + "/statuses",
    repository_url: apiOf(s),
    transient_environment: d.transient,
    production_environment: d.production,
    performed_via_github_app: null,
  };
}

export function deploymentStatusShape(s: Shaping, st: DeploymentStatusFacts) {
  const deployment = deploymentUrl(s, st.deploymentId);
  return {
    url: deployment + "/statuses/" + st.statusId,
    id: st.statusId,
    node_id: restNode("DES", st.statusId),
    state: st.state,
    creator: simpleUser(s.origin, s.people(st.creator.accountId)),
    description: st.description,
    environment: st.environment,
    target_url: st.targetUrl,
    created_at: iso(st.createdAt),
    updated_at: iso(st.createdAt),
    deployment_url: deployment,
    repository_url: apiOf(s),
    environment_url: st.environmentUrl,
    log_url: st.logUrl,
    performed_via_github_app: null,
  };
}

/** The repository's page of an environment's deployments: GitHub's activity log, filtered to it. */
export const environmentHtmlUrl = (s: Shaping, name: string): string =>
  repoHtmlUrl(s.origin, s.repo.owner, s.repo.name) +
  "/deployments/activity_log?environments_filter=" +
  encodeURIComponent(name);

/** An environment's reviewers. A team the caller doesn't see has only its id. */
const reviewersOf = (s: Shaping, e: EnvironmentFacts, seen: ReviewersSeen) =>
  e.rules.reviewers.map((r) => {
    if (r.kind === "account")
      return {
        type: "User" as const,
        reviewer: simpleUser(s.origin, s.people(r.id)),
      };
    const team = seen.teams.get(r.id);
    return {
      type: "Team" as const,
      reviewer:
        team === undefined
          ? { id: r.id }
          : teamShape(
              s.origin,
              { id: seen.ownerId, login: s.repo.owner },
              team,
            ),
    };
  });

/** Where an environment is, as every answer that names one says it. */
const environmentNamed = (s: Shaping, id: number, name: string) => ({
  id,
  node_id: restNode("EN", id),
  name,
  url: apiOf(s) + "/environments/" + encodeURIComponent(name),
  html_url: environmentHtmlUrl(s, name),
});

/** GitHub's rules, each with an id: ours count within the environment's. */
function rulesShape(s: Shaping, e: EnvironmentFacts, seen: ReviewersSeen) {
  const { waitMinutes, preventSelfReview, reviewers, refs } = e.rules;
  const rule = (n: number) => ({
    id: e.environmentId * 10 + n,
    node_id: btoa("GA_" + String(e.environmentId * 10 + n)),
  });
  return [
    ...(waitMinutes === 0
      ? []
      : [{ ...rule(1), type: "wait_timer" as const, wait_timer: waitMinutes }]),
    ...(reviewers.length === 0 && !preventSelfReview
      ? []
      : [
          {
            ...rule(2),
            type: "required_reviewers" as const,
            prevent_self_review: preventSelfReview,
            reviewers: reviewersOf(s, e, seen),
          },
        ]),
    ...(refs === null ? [] : [{ ...rule(3), type: "branch_policy" as const }]),
  ];
}

export function environmentShape(
  s: Shaping,
  e: EnvironmentFacts,
  seen: ReviewersSeen,
) {
  const { refs } = e.rules;
  return {
    ...environmentNamed(s, e.environmentId, e.name),
    created_at: iso(e.createdAt),
    updated_at: iso(e.updatedAt),
    protection_rules: rulesShape(s, e, seen),
    deployment_branch_policy:
      refs === null
        ? null
        : {
            protected_branches: refs === "protected",
            custom_branch_policies: refs !== "protected",
          },
  };
}

/** One of `…/environments/:name/deployment-branch-policies`. */
export const refPolicyShape = (p: RefPolicyFacts) => ({
  id: p.id,
  node_id: btoa("GBP_" + String(p.id)),
  name: p.name,
  type: p.type,
});

/** One of `…/actions/runs/:id/pending_deployments`: an environment that jobs of the run wait at. */
export function pendingDeploymentShape(
  s: Shaping,
  w: {
    readonly environment: EnvironmentFacts;
    readonly jobs: readonly {
      readonly jobId: number;
      readonly askedAt: number;
    }[];
    readonly whyNot: string | null;
    readonly last: {
      readonly sha: string;
      readonly at: number;
      readonly url: string;
    } | null;
  },
  seen: ReviewersSeen,
) {
  const { environment: e, jobs, last } = w;
  const { waitMinutes } = e.rules;
  return {
    environment: environmentNamed(s, e.environmentId, e.name),
    wait_timer: waitMinutes,
    wait_timer_started_at:
      waitMinutes === 0 || jobs.length === 0
        ? null
        : iso(Math.min(...jobs.map((j) => j.askedAt))),
    current_user_can_approve: w.whyNot === null,
    reviewers: reviewersOf(s, e, seen),
    // Ours: why the caller can't approve it, the jobs that wait, and what stands there now.
    why_not: w.whyNot,
    job_ids: jobs.map((j) => j.jobId),
    last_deployment:
      last === null
        ? null
        : {
            sha: last.sha,
            created_at: iso(last.at),
            environment_url: last.url,
          },
  };
}

/** GitHub's `…/actions/runs/:id/approvals`: one for each time somebody approved or rejected. */
export function approvalsShape(s: Shaping, decided: readonly ReviewFacts[]) {
  const acts = Map.groupBy(
    decided,
    (r) =>
      String(r.decidedAt) +
      " " +
      String(r.by?.accountId) +
      " " +
      // An approval stays one once its job has gone.
      String(r.state === "rejected"),
  );
  return [...acts.values()].flatMap((rows) => {
    const [first] = rows;
    if (first?.by == null) return [];
    const environments = new Map(
      rows.map((r) => [
        r.environmentId,
        environmentNamed(s, r.environmentId, r.environment),
      ]),
    );
    return [
      {
        environments: [...environments.values()],
        state: first.state === "rejected" ? "rejected" : "approved",
        user: simpleUser(s.origin, s.people(first.by.accountId)),
        comment: first.note,
        // Ours: when, and the jobs it was for.
        created_at: iso(first.decidedAt),
        job_ids: rows.map((r) => r.jobId),
      },
    ];
  });
}
