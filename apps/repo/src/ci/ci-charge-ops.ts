// What a workflow's job used, charged to the repository's payer (its Tenant) as it ends. The charge is
// queued (ci/charge) in the transaction that ends the job, however it ends, so it is never lost and never
// sent for one that didn't; the queue's step sends it, one Tenant call, and the Tenant applies it once by
// its key (a resend after a failure is a no-op). Whoever owns the repository as it's sent pays.
//
// It counts from when the job's machine was first heard from to when it ended, by githost's own clock:
// what a runner says of its times decides nothing here. In the plan's minutes that's rounded up to a
// minute, as GitHub does; in money it's as long as it was, at the size githost started. A job whose
// machine never came, or that ran on somebody's own computer, charges nothing.
import { DEFAULT_JOB_SIZE } from "@githost/lib/agent-size";
import { isAgentId } from "@githost/directory/read";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import type * as Usage from "../tenant/usage/usage.ts";
import type * as Ci from "./ci.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";

/** ci/charge: one finished job's charge, as the Tenant takes it. */
interface CiChargeMessage extends Usage.CiChargeBody {
  readonly type: "ci/charge";
}

/**
 * ci/caused: the same job's CI, for the home of the agent that set it going (githost#456). A message of
 * its own, so neither telling waits on the other. It says who, since a re-run writes over the run's.
 */
interface CiCausedMessage {
  readonly type: "ci/caused";
  readonly agentId: Repo.AccountId;
  /** Its owner: whose Tenant counts what it used. */
  readonly ownerId: Repo.AccountId;
  readonly chargeKey: string;
  readonly seconds: number;
}

/** The job a charge is for, by repository and job: the Tenant's once-only key. A job run again is another. */
function chargeKey(repoId: number, jobId: number): string {
  return "ci:" + String(repoId) + ":job:" + String(jobId);
}

/** The month a charge lands in, as the Tenant keys its periods: "YYYY-MM", UTC. */
function periodOf(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** Queue the charge for `run`'s job `jobId`, which just ended. Inside the caller's transaction; no subrequests. */
function queueCharge(
  context: Repo.Context,
  run: Ci.RunVal,
  jobId: number,
  now: number,
): void {
  const { sql } = context;
  const { repoId } = context.entity;
  const { attempt, triggeringActor } = run;
  const job = CiPlansSql.selectJob(sql, jobId);
  const ranAt = job?.ranAt ?? null;
  if (job === undefined || ranAt === null || job.computerAsks !== undefined)
    return;
  const ms = Math.max(0, now - ranAt);
  const message: CiChargeMessage = {
    type: "ci/charge",
    chargeKey: chargeKey(repoId, jobId),
    period: periodOf(now),
    seconds: Math.max(1, Math.ceil(ms / 60_000)) * 60,
    workflow: {
      repoId,
      path: run.workflowPath,
      name: run.workflowName,
      size: job.instance ?? DEFAULT_JOB_SIZE,
      ms,
    },
  };
  QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
  const { accountId, ownerId } = triggeringActor;
  // A schedule's own run is nobody's doing, nor is one that it starts; one an agent ran again is.
  if (!isAgentId(accountId) || ownerId === null) return;
  if (attempt === 1 && CiDispatchSql.isScheduled(sql, run)) return;
  const caused: CiCausedMessage = {
    type: "ci/caused",
    agentId: accountId,
    ownerId,
    chargeKey: message.chargeKey,
    seconds: message.seconds,
  };
  QueueSql.enqueue(sql, caused, { priority: Queue.PRIORITY_BACKGROUND });
}

/** ci/charge's step: send the charge to the payer's Tenant. One subrequest. */
async function sendCharge(
  context: Repo.Context,
  message: CiChargeMessage,
): Promise<void> {
  const { type: _type, ...charge } = message;
  await context.ports.tenant.chargeCi(context.entity.tenantId, charge);
}

/** ci/caused's step: tell the agent's home. One subrequest. */
async function sendCaused(
  context: Repo.Context,
  { agentId, ownerId, chargeKey: key, seconds }: CiCausedMessage,
): Promise<void> {
  await context.ports.tenant.addAgentCi(ownerId, agentId, {
    chargeKey: key,
    seconds,
  });
}

export type {
  CiCausedMessage as CausedMessage,
  CiChargeMessage as ChargeMessage,
};
export { chargeKey, periodOf, queueCharge, sendCaused, sendCharge };
