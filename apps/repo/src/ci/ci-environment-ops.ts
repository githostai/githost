// A job's `environment:` (githost#579). As its turn comes, the job is given the environment it named and,
// unless its file says `deployment: false`, a deployment of the run's commit there. From then on every
// change of the job is that deployment's next status, with the job's page as its log and, once it ends,
// the address its runner reports. All of it is in the transaction that changes the job.
//
// A run that isn't trusted (a fork's pull request, or one whose workflow its pusher may not change) records
// none: a stranger's job named `production` would otherwise stand as what's running there.
import type * as Plan from "@githost/engine/plan";
import * as DeploymentsSql from "../deployments/deployments-sql.ts";
import { addStatus } from "../deployments/deployments-status-ops.ts";
import type * as Deployments from "../deployments/deployments.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Plans from "./ci-plans.ts";
import * as CiReviewsSql from "./ci-reviews-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

const text = (v: Plan.Json | undefined): string =>
  typeof v === "string" ? v : "";

/** The job's page, as REST's html_url has it (github-shapes ci.ts). */
function pageOf(plan: Plans.Run, jobId: number): string {
  const { server_url: origin, repository } = plan.github;
  return (
    text(origin) +
    "/" +
    text(repository) +
    "/actions/runs/" +
    String(plan.runId) +
    "/job/" +
    String(jobId)
  );
}

/**
 * Job `job`'s turn has come, and it deploys to `to`: the environment, made now if there was none.
 * Undefined for a run that records nothing. In the step's transaction.
 */
function begin(
  context: Repo.Context,
  plan: Plans.Run,
  run: Ci.RunVal,
  job: Ci.CheckVal,
  to: Plan.Deploys,
  now: number,
): Deployments.EnvironmentVal | undefined {
  if (!plan.trusted) return undefined;
  const { sql, entity } = context;
  const { repoId } = entity;
  const made = DeploymentsSql.ensureEnvironment(sql, repoId, to.name, now);
  const { name } = made;
  if (!to.deployment) {
    CiRunsSql.setEnvironment(sql, job.checkId, name, null);
    return made;
  }
  const creator = run.triggeringActor;
  const { deploymentId } = DeploymentsSql.insertDeployment(sql, {
    repoId,
    sha: run.headOid,
    ref: run.headBranch ?? run.headOid,
    task: "deploy",
    payload: {},
    environment: name,
    description: "",
    creatorId: creator.accountId,
    creatorOwnerId: creator.ownerId,
    transient: false,
    production: name.toLowerCase() === "production",
    createdAt: now,
  });
  CiRunsSql.setEnvironment(sql, job.checkId, name, deploymentId);
  const page = pageOf(plan, job.checkId);
  addStatus(
    sql,
    repoId,
    deploymentId,
    {
      state: "queued",
      description: "",
      environment: name,
      targetUrl: page,
      logUrl: page,
      environmentUrl: "",
      byJob: true,
      autoInactive: true,
    },
    creator,
    now,
  );
  return made;
}

/**
 * Job `job` never went, and its environment's rules are to be met again: the deployment it had is over,
 * and it's given another as it goes. In the caller's transaction.
 */
function takenBack(
  context: Repo.Context,
  run: Ci.RunVal,
  job: Ci.CheckVal,
  now: number,
): void {
  const { sql, entity } = context;
  const id = job.environment?.deploymentId ?? null;
  const d = id === null ? undefined : DeploymentsSql.selectDeployment(sql, id);
  CiRunsSql.setEnvironment(
    sql,
    job.checkId,
    job.environment?.name ?? null,
    null,
  );
  if (d === undefined) return;
  addStatus(
    sql,
    entity.repoId,
    d.deploymentId,
    {
      state: "inactive",
      description: "Never started: the environment's rules changed",
      environment: d.environment,
      targetUrl: d.logUrl,
      logUrl: d.logUrl,
      environmentUrl: "",
      byJob: true,
      autoInactive: true,
    },
    run.triggeringActor,
    now,
  );
}

/**
 * What a job's state says of its deployment. One that was cancelled, or whose machine was lost, may have
 * been halfway: GitHub's `error`, which says nobody knows.
 */
function stateOf(job: Ci.CheckVal): {
  readonly state: Deployments.State;
  readonly description: string;
} {
  if (job.status === "queued") return { state: "queued", description: "" };
  if (job.status !== "completed")
    return { state: "in_progress", description: "" };
  switch (job.conclusion) {
    case "success":
      return { state: "success", description: "" };
    case "cancelled":
      return {
        state: "error",
        description:
          job.startedAt === null
            ? "Cancelled before it started"
            : "Cancelled while it ran",
      };
    case "timed_out":
      return { state: "error", description: "Ran out of time" };
    default:
      return {
        state: "failure",
        description: job.startedAt === null ? "Never started" : "",
      };
  }
}

/**
 * Job `job` of `run` has a new status: its deployment's too, unless somebody deleted it. `url` is where it
 * deployed to, as its runner reported. In the caller's transaction.
 */
function moved(
  context: Repo.Context,
  run: Ci.RunVal,
  job: Ci.CheckVal,
  url: string | undefined,
  now: number,
): void {
  const { environment } = job;
  if (job.status === "completed")
    CiReviewsSql.leave(context.sql, job.checkId, "ended");
  if (environment === null) return;
  const { sql, entity } = context;
  if (url !== undefined) CiRunsSql.setEnvironmentUrl(sql, job.checkId, url);
  if (environment.deploymentId === null) return;
  const d = DeploymentsSql.selectDeployment(sql, environment.deploymentId);
  if (d === undefined) return;
  addStatus(
    sql,
    entity.repoId,
    d.deploymentId,
    {
      ...stateOf(job),
      environment: d.environment,
      targetUrl: d.logUrl,
      logUrl: d.logUrl,
      environmentUrl: url ?? "",
      byJob: true,
      autoInactive: true,
    },
    run.triggeringActor,
    now,
  );
}

export { begin, moved, takenBack };
