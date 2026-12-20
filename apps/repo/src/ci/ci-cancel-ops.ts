// Stopping jobs, whoever asks: a person, a newer run or job of its concurrency group, its matrix, or
// a merge group that went. One that never reported ends here, with nothing of it having run. One
// that's running is told to stop, so its `always()` steps still run: it hears so in its next report's
// answer, and sooner from the pump (ci-pump-ops.ts), which ends it itself if it doesn't.
// Every function runs in its caller's transaction and makes no subrequest.
import { countItems } from "@githost/lib/row-meter-part";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSql from "./ci-sql.ts";

/**
 * Stop `job` of `run`, unless it's over, saying `why` where the stop has a reason of its own (a
 * concurrency group's): on its check run, as its output when it never started, and as an annotation.
 * Whether it ended the job here, when the run is the caller's to settle.
 */
function stopJob(
  access: Repo.ContextAccess,
  run: Ci.RunVal,
  job: Ci.CheckVal,
  now: number,
  why?: CiJobsOps.Failure,
): boolean {
  const { sql } = access.context;
  if (job.status === "completed") return false;
  if (CiPlansSql.selectJob(sql, job.checkId)?.phase === "running") {
    CiPlansSql.setCancel(sql, job.checkId, now);
    CiPlansSql.armPump(sql, now);
    // Its runner ends it; the reason is on its check run now, as GitHub's annotation is.
    if (why !== undefined)
      CiSql.appendAnnotations(
        sql,
        job.checkId,
        [CiJobsOps.reasonAnnotation(why)],
        now,
      );
    return false;
  }
  if (run.attempt !== job.attempt) return false;
  if (why !== undefined) {
    CiJobsOps.putFailed(access, job, run, { ...why, cancelled: true }, now);
    return true;
  }
  CiJobsOps.putJob(
    access,
    job,
    run,
    { status: "completed", conclusion: "cancelled", completedAt: now },
    now,
  );
  return true;
}

/** The jobs settling reads for one item of its caller's rows (countItems). */
const SETTLED_JOBS_AN_ITEM = 4;

/**
 * Bring up to date the runs whose jobs were ended, each once, after the last of them. Each run's jobs
 * are read, and counted: one may be another push's, of any size.
 */
function settleRuns(
  access: Repo.ContextAccess,
  runIds: ReadonlySet<number>,
  now: number,
): void {
  const { sql, entity } = access.context;
  for (const runId of runIds) {
    const run = CiRunsSql.selectRun(sql, entity.repoId, runId);
    if (run !== undefined)
      countItems(
        Math.ceil(CiJobsOps.settleRun(access, run, now) / SETTLED_JOBS_AN_ITEM),
      );
  }
}

/**
 * Stop run `runId`, unless it's over: nothing more of it starts, and what runs is told to stop.
 * `why` is kept with it, so its page can say who or what canceled it; `said` is what each stopped
 * job's check run says, where GitHub has words for it (a concurrency group's).
 * How many jobs it ended here.
 */
function cancelRun(
  access: Repo.ContextAccess,
  runId: number,
  now: number,
  why: Ci.CancelWhy,
  said?: CiJobsOps.Failure,
): number {
  const { sql, entity } = access.context;
  const run = CiRunsSql.selectRun(sql, entity.repoId, runId);
  if (run === undefined || run.status === "completed") return 0;
  CiRunsSql.requestCancel(sql, runId, now, why);
  let ended = 0;
  for (const job of CiRunsSql.selectJobs(
    sql,
    entity.repoId,
    runId,
    run.attempt,
    0,
    CiJobsOps.MAX_JOBS,
  ))
    if (stopJob(access, run, job, now, said)) ended++;
  if (ended > 0) CiJobsOps.settleRun(access, run, now);
  CiPlansSql.releaseRun(sql, runId);
  CiPlansSql.armStep(sql, runId, now);
  return ended;
}

export { cancelRun, settleRuns, stopJob };
