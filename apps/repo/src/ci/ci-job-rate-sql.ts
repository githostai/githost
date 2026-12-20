// What running jobs' tokens have used of the API (migrations/ci 0022). Only ci-job-rate-ops.ts
// writes it, inside its own transaction.
import type { SqlStorage } from "@cloudflare/workers-types";

/** A job's use this hour. A type alias so it can type a SQL cursor's rows. */
type JobRateVal = {
  readonly jobId: number;
  /** The hour's end, epoch seconds. */
  readonly reset: number;
  readonly core: number;
  readonly graphql: number;
  readonly writes: number;
  /** The minute's end, epoch seconds. */
  readonly minuteReset: number;
  readonly minuteWrites: number;
};

function selectJobRate(sql: SqlStorage, jobId: number): JobRateVal | undefined {
  return sql
    .exec<JobRateVal>(
      "SELECT job_id AS jobId, reset, core, graphql, writes, minute_reset AS minuteReset, " +
        "minute_writes AS minuteWrites FROM ci_job_rates WHERE job_id = ?",
      jobId,
    )
    .toArray()[0];
}

function upsertJobRate(sql: SqlStorage, v: JobRateVal): void {
  sql.exec(
    "INSERT OR REPLACE INTO ci_job_rates " +
      "(job_id, reset, core, graphql, writes, minute_reset, minute_writes) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)",
    v.jobId,
    v.reset,
    v.core,
    v.graphql,
    v.writes,
    v.minuteReset,
    v.minuteWrites,
  );
}

/**
 * The most ended rows one charge drops. A charge writes at most one row, so dropping more than one
 * keeps up with them, and none reads more than this however many ended.
 */
const ENDED_DROPPED = 4;

/** Drop rows whose hour ended by `nowS`, ENDED_DROPPED at most: each is a fresh hour when its job asks again. */
function deleteEndedJobRates(sql: SqlStorage, nowS: number): void {
  sql.exec(
    "DELETE FROM ci_job_rates WHERE job_id IN (SELECT job_id FROM ci_job_rates WHERE reset <= ? LIMIT ?)",
    nowS,
    ENDED_DROPPED,
  );
}

export type { JobRateVal as Val };
export {
  selectJobRate as select,
  upsertJobRate as upsert,
  deleteEndedJobRates as deleteEnded,
};
