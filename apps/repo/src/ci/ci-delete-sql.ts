// What deleting a run reads and removes (ci-delete-ops.ts): the run's row, and what its jobs stored.
import type { SqlStorage } from "@cloudflare/workers-types";

/** The run's row: its workflow keeps its number, and the totals follow (migrations/ci/0030). */
function deleteRun(sql: SqlStorage, runId: number): void {
  sql.exec("DELETE FROM ci_runs WHERE run_id = ?", runId);
}

/** The run's logs ZIPs, built or being built, forgotten: the attempts they were of. */
function deleteZips(sql: SqlStorage, runId: number): number[] {
  return sql
    .exec<{ attempt: number }>(
      "DELETE FROM ci_logs_zips WHERE run_id = ? RETURNING attempt",
      runId,
    )
    .toArray()
    .map((r) => r.attempt);
}

/** Where a walk of a run's jobs is: past this job of this attempt. */
interface JobsAfter {
  readonly attempt: number;
  readonly jobId: number;
}

type StoredJobRow = {
  readonly jobId: number;
  readonly attempt: number;
  /** The job whose log this one shows: its own, or an earlier attempt's it was carried from. */
  readonly logJobId: number;
  /** 1 while its log is in the bucket. */
  readonly logged: number;
  readonly logParts: number;
  /** 1 when it wrote a step summary. */
  readonly summary: number;
};

/** The run's next jobs of every attempt, at most `limit`, and what each has in the bucket. */
function selectStoredJobs(
  sql: SqlStorage,
  runId: number,
  after: JobsAfter,
  limit: number,
): StoredJobRow[] {
  return sql
    .exec<StoredJobRow>(
      "SELECT c.check_id AS jobId, c.attempt, coalesce(c.log_of, c.check_id) AS logJobId, " +
        "c.log_at IS NOT NULL AND c.log_gone_at IS NULL AS logged, c.log_parts AS logParts, " +
        "s.job_id IS NOT NULL AS summary FROM ci_checks c LEFT JOIN ci_summaries s ON s.job_id = c.check_id " +
        "WHERE c.run_id = ? AND (c.attempt, c.check_id) > (?, ?) ORDER BY c.attempt, c.check_id LIMIT ?",
      runId,
      after.attempt,
      after.jobId,
      limit,
    )
    .toArray();
}

/**
 * Those jobs keep nothing: their logs are gone as of `now`, their summaries and their plans
 * forgotten. A plan whose container isn't stopped yet stays: the pump stops it by that.
 */
function forgetStored(
  sql: SqlStorage,
  jobIds: readonly number[],
  now: number,
): void {
  const ids = JSON.stringify(jobIds);
  sql.exec(
    "UPDATE ci_checks SET log_gone_at = ? WHERE check_id IN (SELECT value FROM json_each(?)) " +
      "AND log_at IS NOT NULL AND log_gone_at IS NULL",
    now,
    ids,
  );
  sql.exec(
    "DELETE FROM ci_summaries WHERE job_id IN (SELECT value FROM json_each(?))",
    ids,
  );
  sql.exec(
    "DELETE FROM ci_job_plans WHERE job_id IN (SELECT value FROM json_each(?)) AND phase = 'over'",
    ids,
  );
  sql.exec(
    "DELETE FROM ci_reviews WHERE job_id IN (SELECT value FROM json_each(?))",
    ids,
  );
}

export type { JobsAfter, StoredJobRow };
export { deleteRun, deleteZips, forgetStored, selectStoredJobs };
