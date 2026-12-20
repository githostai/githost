// Deleting a workflow run (GitHub's DELETE …/actions/runs/:id). The run is gone from the API at once;
// ci/drop-run then deletes what it stored (artifacts, logs, step summaries), a batch a step, through
// the releases aspect's delete queue, and gives the owner's storage back.
//
// Its jobs' check runs stay at their commit, so what they said there still counts: deleting a failed
// run can't turn a required check green (CiSql's runnerState). Its registrations stay too, so a
// dispatch tried again doesn't make the run a second time. Its minutes were charged as it finished.
import * as Queue from "@githost/lib/queue";
import { countItems } from "@githost/lib/row-meter-part";
import { HttpError } from "@githost/lib/http-error";
import * as AuditSql from "@githost/lib/audit-sql";
import * as QueueSql from "@githost/lib/queue-sql";
import * as AuditActs from "../audit/audit-acts.ts";
import * as ReleasesActor from "../releases/releases-actor.ts";
import type * as Repo from "../repo/repo.ts";
import * as CiArtifactsOps from "./ci-artifacts-ops.ts";
import * as CiDeleteSql from "./ci-delete-sql.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiLogsOps from "./ci-logs-ops.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** The artifacts, then the jobs, one ci/drop-run step takes, at most. */
const DROP_BATCH = 100;

/** ci/drop-run: what deleted run `runId` stored, from past `after` in its jobs. */
interface DropRunMessage {
  readonly type: "ci/drop-run";
  readonly runId: number;
  readonly after: CiDeleteSql.JobsAfter;
}

function enqueueDrop(
  context: Repo.Context,
  runId: number,
  after: CiDeleteSql.JobsAfter,
  now: number,
): void {
  const message: DropRunMessage = { type: "ci/drop-run", runId, after };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/**
 * DELETE /ci/runs/:id: a finished run, gone, and in the audit log as deleted by whoever asked. 404
 * for none; 403 for one that's still going or is about to run again.
 */
function deleteRun(
  access: Repo.ContextAccess,
  runId: number,
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const { repoId } = context.entity;
  AuditActs.byCaller(access, { now }, () => {
    const run = CiRunsSql.selectRun(sql, repoId, runId);
    if (run === undefined)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "no workflow run " + String(runId),
      });
    const waiting = CiDispatchSql.rerunWaiting(sql, runId)?.state;
    if (
      run.status !== "completed" ||
      waiting === "pending" ||
      waiting === "sent"
    )
      // Not 409: gh reads that as "cannot delete a workflow run that is completed".
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message:
          "Could not delete the workflow run: it hasn't finished. Cancel it first.",
      });
    CiDeleteSql.deleteRun(sql, runId);
    const zips = CiDeleteSql.deleteZips(sql, runId);
    countItems(zips.length);
    ReleasesActor.enqueueDelete(
      context,
      zips.map((attempt) => CiLogsOps.logsZipKey(repoId, runId, attempt)),
      now,
    );
    enqueueDrop(context, runId, { attempt: 0, jobId: 0 }, now);
    AuditSql.entry(sql, {
      what: "run",
      who: null,
      on: { kind: "repository", id: repoId },
      before: {
        run: runId,
        workflow: run.workflowId,
        number: run.runNumber,
        oid: run.headOid,
        conclusion: run.conclusion,
      },
      after: null,
    });
  });
}

/**
 * ci/drop-run's receiver: one batch, in one transaction with the deletes it queues and the next
 * step, so a step run again finds its work done. The artifacts first, then the jobs.
 */
function dropRun(
  context: Repo.Context,
  message: DropRunMessage,
  now: number,
): void {
  const { runId } = message;
  const { repoId } = context.entity;
  context.storage.transactionSync(() => {
    if (CiArtifactsOps.dropOfRun(context, runId, DROP_BATCH, now)) {
      enqueueDrop(context, runId, message.after, now);
      return;
    }
    const jobs = CiDeleteSql.selectStoredJobs(
      context.sql,
      runId,
      message.after,
      DROP_BATCH,
    );
    countItems(jobs.length);
    CiDeleteSql.forgetStored(
      context.sql,
      jobs.map((j) => j.jobId),
      now,
    );
    ReleasesActor.enqueueDelete(
      context,
      [
        ...new Set(
          jobs.flatMap((j) => [
            ...(j.logged === 1 ? [CiLogsOps.logKey(repoId, j.logJobId)] : []),
            ...(j.summary === 1
              ? [CiArtifactsOps.summaryKey(repoId, j.jobId)]
              : []),
          ]),
        ),
      ],
      now,
    );
    // A job that ended with no whole log has only its live parts.
    for (const j of jobs)
      if (j.logged === 0 && j.logParts > 0)
        CiLogsOps.enqueueDropParts(context, j.jobId, j.logParts, now);
    const last = jobs.at(-1);
    if (last !== undefined && jobs.length === DROP_BATCH)
      enqueueDrop(
        context,
        runId,
        { attempt: last.attempt, jobId: last.jobId },
        now,
      );
  });
}

export type { DropRunMessage };
export { DROP_BATCH, deleteRun, dropRun };
