// The ci aspect's messages. ci/dispatch: plan the due dispatches and register their runs, a few a step
// (ci-dispatch-ops.ts). One is queued at a time (ci_dispatch_armed), so a burst of pushes is one step.
// ci/step: what a run does next (ci-step-ops.ts), one queued for each run. ci/pump: start, watch and
// stop the jobs' containers, a few a pump (ci-pump-ops.ts), one queued for the repository.
// ci/charge: a finished job's CI minutes and machine, to the payer's Tenant (ci-charge-ops.ts).
// ci/caused: the same, to the home of the agent that set the run going.
// ci/prune: expired CI logs and logs ZIPs deleted from the engine's bucket, a batch a step
// (ci-retention-ops.ts). One is queued at a time (ci_prune_armed), at most daily unless a step found
// a full batch or the retention was shortened.
// ci/drop-parts: a job's live log parts deleted, a while after its whole log replaced them (ci-logs-ops.ts).
// ci/drop-run: what a deleted run stored, a batch a step (ci-delete-ops.ts).
// ci/expire-artifacts: artifacts past their expiry retired, their bytes queued for deletion
// (ci-artifacts-ops.ts), queued for each artifact's expiry as it's reserved.
// ci/abandon-artifact, ci/abandon-cache: an upload still open once nothing can finish it is failed
// and its R2 upload aborted, queued for each as it's reserved.
// ci/learn: what the default branch's workflows listen for, read when it moves; ci/trigger: an issue's
// or a comment's event starting them; ci/schedule: the schedules due (ci-default-ops.ts). Each
// repository's are in its own object, so no object holds everyone's schedules.
import * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as CiArtifactsOps from "./ci-artifacts-ops.ts";
import * as CiCachesOps from "./ci-caches-ops.ts";
import * as CiChargeOps from "./ci-charge-ops.ts";
import * as CiDefaultOps from "./ci-default-ops.ts";
import * as CiDeleteOps from "./ci-delete-ops.ts";
import * as CiDispatchOps from "./ci-dispatch-ops.ts";
import * as CiLogsOps from "./ci-logs-ops.ts";
import type * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiPumpOps from "./ci-pump-ops.ts";
import * as CiRetentionOps from "./ci-retention-ops.ts";
import * as CiStepOps from "./ci-step-ops.ts";

interface CiDispatchMessage {
  readonly type: "ci/dispatch";
}

interface CiPruneMessage {
  readonly type: "ci/prune";
}

type CiMessage =
  | CiDispatchMessage
  | CiPlansSql.StepMessage
  | CiPlansSql.PumpMessage
  | CiPruneMessage
  | CiDefaultOps.Message
  | CiChargeOps.ChargeMessage
  | CiChargeOps.CausedMessage
  | CiLogsOps.DropPartsMessage
  | CiDeleteOps.DropRunMessage
  | CiArtifactsOps.ExpireArtifactsMessage
  | CiArtifactsOps.AbandonArtifactMessage
  | CiCachesOps.AbandonCacheMessage;

function receiveCiMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: CiMessage,
): Promise<void> {
  switch (message.type) {
    case "ci/dispatch":
      return CiDispatchOps.sendDue(access.context, Date.now());
    case "ci/step":
      return CiStepOps.step(access.context, message, Date.now());
    case "ci/pump":
      return CiPumpOps.pump(access.context, Date.now());
    case "ci/learn":
      return CiDefaultOps.receiveLearn(access.context, message, Date.now());
    case "ci/trigger":
      return CiDefaultOps.receiveTrigger(access.context, message, Date.now());
    case "ci/schedule":
      CiDefaultOps.fireDue(access.context, message, Date.now());
      return Promise.resolve();
    case "ci/charge":
      return CiChargeOps.sendCharge(access.context, message);
    case "ci/caused":
      return CiChargeOps.sendCaused(access.context, message);
    case "ci/prune":
      return CiRetentionOps.prune(access.context, Date.now());
    case "ci/drop-parts":
      return CiLogsOps.dropParts(access.context, message);
    case "ci/drop-run":
      CiDeleteOps.dropRun(access.context, message, Date.now());
      return Promise.resolve();
    case "ci/expire-artifacts":
      return CiArtifactsOps.receiveExpiry(access.context, Date.now());
    case "ci/abandon-artifact":
      return CiArtifactsOps.receiveAbandon(access.context, message, Date.now());
    case "ci/abandon-cache":
      return CiCachesOps.receiveAbandon(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

const ciPolicies: Queue.Policies<CiMessage> = {
  "ci/dispatch": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "It is the only planner of pending dispatches: lost, the armed mark stays set, nothing arms another, and every run asked for from then on waits forever.",
    cost: CiDispatchOps.DISPATCH_COST,
    // The step's own, which is all that one starting nothing takes, for at most DISPATCH_BATCH
    // dispatches: about 58 read in the api suite's ci shard, whose dispatches are for pulls and
    // releases as well as pushes and shape GitHub's body for each (18 in the rows and system suites).
    // The repository's pack list, which it reads its files from, is kept in memory until something
    // writes packs (PacksSql.selectPacks), so only the first read after a write reads it, a row a
    // pack. Then each job it registers: its check and that one's indexes, its plan, its
    // place among its commit's checks, and two events. A run counts as three jobs more
    // (CiDispatchOps.RUN_ITEMS). The runs its own replace in their concurrency group end in it too, and
    // count the same way. Ending a job is what reads the most, about 77: its two events, and why it
    // ended, on its check.
    rows: {
      read: 80,
      written: 10,
      each: { read: 80, written: 14, most: CiDispatchOps.DISPATCH_ITEMS },
    },
  },
  "ci/step": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "It is what starts a run's next jobs once those they need are over, and lets the next of its concurrency group go: lost, the run waits until something else of it changes, which may be never. It's queued because it calls the planner. Its receiver never throws: a failed call arms its own retry.",
    cost: CiStepOps.STEP_COST,
    // The run, its plan and its groups, then an item for each job it ends, stops or makes, and one for
    // every four of the run's it reads, which it does up to three times, and of those it starts. Ending
    // a job reads about 77, as a ci/dispatch's does; making one writes the most, 15. A run of its
    // group that one of its jobs replaces counts as it does there.
    rows: {
      read: 50,
      written: 10,
      each: { read: 100, written: 17, most: CiStepOps.STEP_ITEMS },
    },
  },
  "ci/pump": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "It is the only starter, watcher and stopper of jobs' containers: lost, the mark (ci_pump) stays set, nothing arms another for a later time, jobs wait for good and those that are over keep their places. It's queued because it's scheduled and calls out. Its receiver never throws: what fails is tried again at its own time.",
    cost: CiPumpOps.PUMP_COST,
    // Its own reads, then each job in flight, which it looks at a few times (a waiting one about 2
    // rows, a running one 5), and what it starts, stops or ends, which count as more (CiPumpOps).
    // About 9 read an item measured across the API suite's pumps, 331 items in two.
    rows: {
      read: 50,
      written: 10,
      each: { read: 10, written: 3, most: CiPumpOps.PUMP_ITEMS },
    },
  },
  "ci/learn": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "It is what puts a new schedule on the clock and takes a deleted one off: lost, a schedule waits for the next push to the default branch. Its receiver never throws: a failed read queues its own retry, until the tip is read.",
    // The engine's read of the workflow files.
    cost: 1,
    // What it reads of each workflow file's row, asks, listeners and schedules; and it writes what
    // changed in them, a new file's being the most.
    // Each file read, and each workflow that asked for something before it: never one whose file is
    // gone, once a read has cleared what it asked.
    rows: {
      read: 25,
      written: 5,
      each: { read: 15, written: 6, most: 2 * 100 },
    },
  },
  "ci/trigger": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "It is the only thing that starts an issue's or a comment's workflows, or those that wait for another's run: lost, the run never happens and nothing says so. Its receiver never throws: a failed call queues its own retry, for 6 hours, and then a failed run says it didn't start.",
    // The engine's read, when ci/learn hasn't made it yet, and the names in the event's body, with a run's commit.
    cost: 3,
    // Each workflow listening for the event, and when it reads a push first, what ci/learn reads.
    rows: {
      read: 30,
      written: 10,
      each: { read: 15, written: 6, most: 3 * 100 },
    },
  },
  "ci/schedule": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "It is the repository's clock: lost, its armed mark stays set and no schedule runs again until one is added. SQL only, so it has nothing to fail on.",
    cost: 0,
    // Each schedule due, a batch at most: its next run, and its dispatch.
    rows: {
      read: 20,
      written: 10,
      each: { read: 6, written: 9, most: CiDefaultOps.SCHEDULE_BATCH },
    },
  },
  "ci/charge": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "It is the only record of what a finished job used: lost, the payer is never charged for it, and neither the plan's minutes nor the month's limit on machines sees it.",
    // The Tenant's charge.
    cost: 1,
    // The message alone: its charge is the Tenant's rows.
    rows: { read: 20, written: 4 },
  },
  "ci/caused": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "It is the only word its agent's home gets of the attempt's minutes: lost, the agent's page says it caused less CI than it did.",
    // The Tenant's count.
    cost: 1,
    // The message alone: its count is the Tenant's rows.
    rows: { read: 20, written: 4 },
  },
  "ci/prune": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "It is the only deleter of expired CI logs and logs ZIPs: lost, the armed mark stays set, nothing arms another, and expired bytes stay in R2 for good. It's queued because it's scheduled: for the oldest kept log's expiry, at most daily unless a step found a full batch. Its receiver never throws: a failed delete arms its own retry.",
    // One EngineService /logs/delete of at most PRUNE_BATCH keys.
    cost: 1,
    // Each key deleted, a log's or a ZIP's, a batch at most: found, then marked or dropped.
    rows: {
      read: 15,
      written: 4,
      each: { read: 5, written: 2, most: CiRetentionOps.PRUNE_BATCH },
    },
  },
  "ci/drop-parts": {
    kind: "may-be-dropped",
    why: "The parts are a copy of the whole log, read only while the job ran: lost, they stay in R2 until the bucket's lifecycle rule on ci/ takes them, and no reader sees a difference. Its receiver never throws.",
    // One EngineService /logs/delete of at most MAX_LOG_PARTS keys.
    cost: 1,
    // No rows of its own: its keys are in the message.
    rows: { read: 10, written: 2 },
  },
  "ci/drop-run": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "It is the only deleter of what a deleted run stored: lost, its artifacts stay listed and billed, and its logs stay in R2. It's queued because a run of many attempts stores more than one step takes. SQL only, so it has nothing to fail on.",
    // The deletes and settles are queued.
    cost: 0,
    // Its items are the artifacts and the jobs it takes, a page of each: measured at 4 read and 5
    // written an artifact, and at most 15 and 4 a job.
    rows: {
      read: 12,
      written: 6,
      each: { read: 15, written: 5, most: 2 * CiDeleteOps.DROP_BATCH },
    },
  },
  "ci/expire-artifacts": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "One waits for the repository, for the next artifact to expire, and each step queues the next: lost, nothing expires until another artifact is uploaded, and what's past its expiry stays downloadable and billed. Its bytes go through releases/delete-objects, which retries. Its receiver never throws.",
    // SQL only: the deletes and settles are queued.
    cost: 0,
    // Each artifact due, a batch at most: its state, and its delete and settle queued.
    rows: {
      read: 15,
      written: 6,
      each: { read: 6, written: 6, most: CiArtifactsOps.EXPIRE_BATCH },
    },
  },
  "ci/abandon-artifact": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Scheduled for when the job's claims are dead: the only thing that fails an artifact upload nobody finished and aborts it in R2 before its retention runs out. Lost, its multipart upload stays open until the bucket's abort rule. Its receiver never throws.",
    // R2's abort.
    cost: 1,
    // The upload's row, and for a cache its hold's settle queued.
    rows: { read: 10, written: 10 },
  },
  "ci/abandon-cache": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Scheduled for STALE_UPLOAD_MS after the reservation: the only thing that fails a cache upload nobody finished, gives its hold back and aborts it in R2. Lost, its multipart upload stays open until the bucket's abort rule. Its receiver never throws.",
    // R2's abort.
    cost: 1,
    // The upload's row, and for a cache its hold's settle queued.
    rows: { read: 10, written: 10 },
  },
};

export type {
  CiMessage as Message,
  CiDispatchMessage as DispatchMessage,
  CiPruneMessage as PruneMessage,
};
export { receiveCiMessage as receive, ciPolicies as policies };
