// An environment's rules once more, as a job leaves for a machine (githost#579). A job that met them may
// queue long after: behind another deployment in its concurrency group, for one of the payer's places, or
// for somebody's computer that's offline. Whoever changes the rules meanwhile, because something is wrong
// say, means that job too. So it goes back to wait under the rules as they stand, asks its reviewers
// again, and gives back whatever it held.
//
// Looking as it leaves covers every way the rules change, a branch rule's too (`refs: "protected"`), and
// is a few rows of one job, where finding every queued job as a rule changes would have no bound.
import type * as Repo from "../repo/repo.ts";
import * as CiConcurrencyOps from "./ci-concurrency-ops.ts";
import * as CiEnvironmentOps from "./ci-environment-ops.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import type * as Plans from "./ci-plans.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiReviewsOps from "./ci-reviews-ops.ts";
import * as CiReviewsSql from "./ci-reviews-sql.ts";
import * as CiStopOps from "./ci-stop-ops.ts";

/**
 * Whether job `jobId`, about to be given to a machine, still may go. If not, it has gone back to wait, or
 * ended where a container may have it already. Called with no await before what gives it the job.
 */
function mayLeave(
  access: Repo.ContextAccess,
  jobId: number,
  now: number,
): boolean {
  const { context } = access;
  const { sql, storage } = context;
  return storage.transactionSync(() => {
    const job = CiPlansSql.selectJob(sql, jobId);
    const to = job?.environment;
    if (job === undefined || to === undefined) return true;
    const plan = CiPlansSql.selectRun(sql, job.runId);
    if (plan === undefined || CiReviewsOps.stands(sql, plan, to)) return true;
    const found = CiStopOps.liveJob(context, jobId);
    if (found === undefined) return false;
    // A container may have been asked for. A computer takes its job by asking here, so it has nothing yet.
    if (job.computerAsks === undefined && job.sentAt !== null) {
      CiJobsOps.failJob(
        access,
        found.check,
        found.run,
        {
          title: "Not started",
          why:
            to.name +
            "'s rules changed as this job was starting. Re-run it to deploy under the new ones",
        },
        now,
      );
      return false;
    }
    back(access, job, to, found, now);
    return false;
  });
}

function back(
  access: Repo.ContextAccess,
  job: Plans.Job,
  to: Plans.Environment,
  found: NonNullable<ReturnType<typeof CiStopOps.liveJob>>,
  now: number,
): void {
  const { sql } = access.context;
  const { jobId, runId } = job;
  if (to.id !== undefined)
    CiReviewsSql.askAgain(
      sql,
      { jobId, runId, environmentId: to.id, environment: to.name },
      CiReviewsOps.gone(sql, to),
      now,
    );
  CiEnvironmentOps.takenBack(access.context, found.run, found.check, now);
  CiPlansSql.setWaiting(sql, jobId);
  CiConcurrencyOps.giveBack(access, jobId, now);
  // The run's next step meets the rules again; the pump gives back the payer's place.
  CiPlansSql.armStep(sql, runId, now);
  CiPlansSql.armPump(sql, now);
}

export { mayLeave };
