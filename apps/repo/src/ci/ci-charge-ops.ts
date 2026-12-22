// CI minutes, charged to the repository's payer (its Tenant) when a run attempt finishes, as main's
// plans-ci did. The charge is queued (ci/charge) in the transaction that finishes the attempt, so it
// is never lost and never sent for an attempt that didn't finish; the queue's step sends it, one
// Tenant call, and the Tenant applies it once by its key (a resend after a failure is a no-op).
// What the charge is worth is CiRunsSql.selectAttemptMinutes: each job that ran, rounded up to a
// minute on its own. An attempt no runner ran charges nothing and queues nothing.
import { isAgentId } from "@githost/directory/read";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import type * as Usage from "../tenant/usage/usage.ts";
import type * as Ci from "./ci.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** ci/charge: one finished attempt's charge, as the Tenant takes it. */
interface CiChargeMessage extends Usage.CiChargeBody {
  readonly type: "ci/charge";
}

/**
 * ci/caused: the same attempt's CI, for the home of the agent that set it going (githost#456). A message of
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

/** The run attempt a charge is for, by repository, run and attempt: the Tenant's once-only key. */
function chargeKey(repoId: number, runId: number, attempt: number): string {
  return (
    "ci:" + String(repoId) + ":run:" + String(runId) + ":" + String(attempt)
  );
}

/** The month a charge lands in, as the Tenant keys its periods: "YYYY-MM", UTC. */
function periodOf(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/**
 * Queue the charge for `run`'s latest attempt, which just finished. Inside the caller's
 * transaction; no subrequests.
 */
function queueCharge(context: Repo.Context, run: Ci.RunVal, now: number): void {
  const { sql } = context;
  const { runId, attempt, triggeringActor } = run;
  const minutes = CiRunsSql.selectAttemptMinutes(sql, runId, attempt);
  if (minutes === 0) return;
  const message: CiChargeMessage = {
    type: "ci/charge",
    chargeKey: chargeKey(context.entity.repoId, runId, attempt),
    period: periodOf(now),
    seconds: minutes * 60,
  };
  QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
  const { accountId, ownerId } = triggeringActor;
  // A schedule's own run is nobody's doing; one an agent ran again is.
  if (!isAgentId(accountId) || ownerId === null) return;
  if (run.event === "schedule" && attempt === 1) return;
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
  await context.ports.tenant.chargeCi(context.entity.tenantId, {
    chargeKey: message.chargeKey,
    period: message.period,
    seconds: message.seconds,
  });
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
