// A deployment's next status, however it comes: through the API (deployments-ops.ts), or from the
// workflow job whose deployment it is (ci/ci-environment-ops.ts). Local SQL, in the caller's transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "../repo/repo.ts";
import * as WatchesOnceArm from "../watches/watches-once-arm.ts";
import * as DeploymentsSql from "./deployments-sql.ts";
import type * as Deployments from "./deployments.ts";

/** What a status says; an address left out is none. */
interface Said {
  readonly state: Deployments.State;
  readonly description: string;
  /** Where the deployment is from now on, by the environment's own name. */
  readonly environment: string;
  readonly targetUrl: string;
  readonly logUrl: string;
  readonly environmentUrl: string;
  /** Whether a workflow's job says it, and not somebody through the API. */
  readonly byJob: boolean;
  /** Whether a success marks the environment's earlier ones inactive. */
  readonly autoInactive: boolean;
}

/**
 * A status of deployment `deploymentId`, by `creator`. A success with autoInactive marks inactive each
 * earlier non-transient deployment in that environment that succeeded (DeploymentsSql.activeBefore).
 */
function addStatus(
  sql: SqlStorage,
  repoId: number,
  deploymentId: number,
  said: Said,
  creator: Repo.Actor,
  now: number,
): Deployments.StatusVal {
  const by = {
    repoId,
    creatorId: creator.accountId,
    creatorOwnerId: creator.ownerId,
    createdAt: now,
  };
  const { autoInactive, ...status } = said;
  const made = DeploymentsSql.insertStatus(sql, {
    ...by,
    deploymentId,
    ...status,
  });
  const failed = said.state === "failure" || said.state === "error";
  if (said.state === "success" || failed)
    WatchesOnceArm.deployed(sql, said.environment, deploymentId, failed);
  if (said.state === "success" && autoInactive)
    for (const before of DeploymentsSql.activeBefore(
      sql,
      said.environment,
      deploymentId,
    ))
      DeploymentsSql.insertStatus(sql, {
        ...by,
        deploymentId: before.deploymentId,
        state: "inactive",
        description: "",
        environment: before.environment,
        targetUrl: "",
        logUrl: "",
        environmentUrl: before.environmentUrl,
        byJob: said.byJob,
      });
  return made;
}

export { addStatus };
