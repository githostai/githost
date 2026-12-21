// A job's GITHUB_TOKEN on the API (docs/api/rate-limits.md): the front that received it asks here,
// once a request, whether its job still runs, and charges the request in the same call. auth does
// both for an account's credential; a job has no account, and only its repository knows if it's live.
import { HttpError } from "@githost/lib/http-error";
import type { Claims } from "@githost/lib/claims";
import type * as Rate from "@githost/lib/ratelimit";
import type * as Repo from "../repo/repo.ts";
import * as TokenRate from "../repo/token-rate.ts";
import * as CiJobRateSql from "./ci-job-rate-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** GitHub's GITHUB_TOKEN limit, an hour, each of core and graphql; the writes are an account's. */
const JOB_LIMITS = {
  perHour: 1000,
  writesPerMinute: 80,
  writesPerHour: 500,
} as const satisfies TokenRate.Limits;

/**
 * Charge the job whose claims these are. 401 once it has ended, or a re-run replaced its attempt:
 * its token is no credential any more. A refused request changes nothing; a late charge is never
 * refused. Local SQL, in one transaction.
 */
function charge(
  access: Repo.ContextAccess,
  claims: Claims | undefined,
  asked: TokenRate.Charge,
  now: number,
): Rate.State {
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    if (
      claims?.kind !== "job" ||
      claims.repoId !== context.entity.repoId ||
      CiRunsSql.jobLive(sql, claims.run, claims.job, claims.attempt) ===
        undefined
    )
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "Bad credentials",
      });
    const nowS = Math.floor(now / 1000);
    const { state, next } = TokenRate.charge(
      CiJobRateSql.select(sql, claims.job),
      asked,
      JOB_LIMITS,
      nowS,
    );
    if (next !== undefined) {
      CiJobRateSql.deleteEnded(sql, nowS);
      CiJobRateSql.upsert(sql, { ...next, jobId: claims.job });
    }
    return state;
  });
}

export { JOB_LIMITS, charge };
