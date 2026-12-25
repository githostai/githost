// The jobs at their environments' rules (ci_reviews, migration ci 0043), and the environments' secrets.
// Every read is one row, one run's jobs, or the jobs before one environment (at most MAX_WAITING).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Acts from "../acts/acts.ts";
import type * as Deployments from "../deployments/deployments.ts";
import type * as Repo from "../repo/repo.ts";
import type * as SavedNames from "../saved-names/saved-names.ts";
import type * as Ci from "./ci.ts";

type ReviewRow = {
  readonly jobId: number;
  readonly runId: number;
  readonly environmentId: number;
  readonly environment: string;
  readonly askedAt: number;
  readonly state: Ci.ReviewState;
  readonly byId: number | null;
  readonly byOwnerId: number | null;
  readonly note: string;
  readonly decidedAt: number | null;
};

const COLUMNS =
  "job_id AS jobId, run_id AS runId, environment_id AS environmentId, environment, asked_at AS askedAt, " +
  "state, by_id AS byId, by_owner_id AS byOwnerId, note, decided_at AS decidedAt";

const fromRow = ({ byId, byOwnerId, ...r }: ReviewRow): Ci.Review => ({
  ...r,
  by: byId === null ? null : { accountId: byId, ownerId: byOwnerId },
});

function selectReview(sql: SqlStorage, jobId: number): Ci.Review | undefined {
  return sql
    .exec<ReviewRow>(
      "SELECT " + COLUMNS + " FROM ci_reviews WHERE job_id = ?",
      jobId,
    )
    .toArray()
    .map(fromRow)[0];
}

/** A run's, every attempt's, in the order its jobs were made. */
function selectOfRun(sql: SqlStorage, runId: number): Ci.Review[] {
  return sql
    .exec<ReviewRow>(
      "SELECT " + COLUMNS + " FROM ci_reviews WHERE run_id = ? ORDER BY job_id",
      runId,
    )
    .toArray()
    .map(fromRow);
}

/** The job starts to wait: afresh, whatever it waited for before. */
function insertReview(
  sql: SqlStorage,
  job: Pick<Ci.Review, "jobId" | "runId" | "environmentId" | "environment">,
  now: number,
): Ci.Review {
  return fromRow(
    sql
      .exec<ReviewRow>(
        "INSERT OR REPLACE INTO ci_reviews (job_id, run_id, environment_id, environment, asked_at, state) " +
          "VALUES (?, ?, ?, ?, ?, 'waiting') RETURNING " +
          COLUMNS,
        job.jobId,
        job.runId,
        job.environmentId,
        job.environment,
        now,
      )
      .one(),
  );
}

/** `by` approved or rejected it, if it still waits. */
function decide(
  sql: SqlStorage,
  jobId: number,
  state: "approved" | "rejected",
  by: Repo.Actor,
  act: Acts.Id,
  note: string,
  now: number,
): void {
  sql.exec(
    "UPDATE ci_reviews SET state = ?, by_id = ?, by_owner_id = ?, by_act = ?, note = ?, decided_at = ? " +
      "WHERE job_id = ? AND state = 'waiting'",
    state,
    by.accountId,
    by.ownerId,
    act,
    note,
    now,
    jobId,
  );
}

/** Its environment asks for no reviewer (any more): it waits only for the time to pass. */
function needNobody(sql: SqlStorage, jobId: number): void {
  sql.exec(
    "UPDATE ci_reviews SET state = 'approved' WHERE job_id = ? AND state = 'waiting'",
    jobId,
  );
}

/** The job goes, or ended before it could: nobody waits, and an approval is used up. */
function leave(
  sql: SqlStorage,
  jobId: number,
  state: "passed" | "ended",
): void {
  sql.exec(
    "UPDATE ci_reviews SET state = ? WHERE job_id = ? AND state IN ('waiting', 'approved')",
    state,
    jobId,
  );
}

/**
 * A job that had gone is back before its environment, and whoever approved it is asked again; `gone`: the
 * environment it met was deleted, so it fails as those that waited there did.
 */
function askAgain(
  sql: SqlStorage,
  job: Pick<Ci.Review, "jobId" | "runId" | "environmentId" | "environment">,
  gone: boolean,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ci_reviews (job_id, run_id, environment_id, environment, asked_at, state) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (job_id) DO UPDATE SET state = excluded.state, by_id = NULL, by_owner_id = NULL, " +
      "by_act = NULL, note = '', decided_at = NULL",
    job.jobId,
    job.runId,
    job.environmentId,
    job.environment,
    now,
    gone ? "dropped" : "waiting",
  );
}

/** Whether any job of run `runId` waits at an environment. */
const waitsIn = (sql: SqlStorage, runId: number): boolean =>
  sql
    .exec(
      "SELECT 1 FROM ci_reviews WHERE run_id = ? AND state IN ('waiting', 'approved') LIMIT 1",
      runId,
    )
    .toArray().length > 0;

/** How many jobs wait before an environment. */
const countWaiting = (sql: SqlStorage, environmentId: number): number =>
  sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM ci_reviews INDEXED BY ci_reviews_live " +
        "WHERE state IN ('waiting', 'approved') AND environment_id = ?",
      environmentId,
    )
    .one().n;

/**
 * The environment's rules changed, or (`gone`) it was deleted: whoever approved a job did so under the
 * old ones, so it's asked again. The runs whose jobs these are.
 */
function resetWaiting(
  sql: SqlStorage,
  environmentId: number,
  gone: boolean,
): ReadonlySet<number> {
  return new Set(
    sql
      .exec<{ runId: number }>(
        "UPDATE ci_reviews INDEXED BY ci_reviews_live SET state = ?, by_id = NULL, by_owner_id = NULL, " +
          "by_act = NULL, note = '', decided_at = NULL " +
          "WHERE state IN ('waiting', 'approved') AND environment_id = ? RETURNING run_id AS runId",
        gone ? "dropped" : "waiting",
        environmentId,
      )
      .toArray()
      .map((r) => r.runId),
  );
}

// ---- whom a run asked ----

interface AskVal {
  readonly environment: string;
  /** The environment's reviewers as they were told. */
  readonly reviewers: readonly Deployments.Reviewer[];
  readonly askedAt: number;
}

function selectAsks(sql: SqlStorage, runId: number): AskVal[] {
  return sql
    .exec<{ environment: string; reviewers: string; askedAt: number }>(
      "SELECT environment, reviewers, asked_at AS askedAt FROM ci_review_asks WHERE run_id = ?",
      runId,
    )
    .toArray()
    .map((r) => ({
      ...r,
      reviewers: JSON.parse(r.reviewers) as Deployments.Reviewer[],
    }));
}

function insertAsk(sql: SqlStorage, runId: number, ask: AskVal): void {
  sql.exec(
    "INSERT INTO ci_review_asks (run_id, environment, reviewers, asked_at) VALUES (?, ?, ?, ?)",
    runId,
    ask.environment,
    JSON.stringify(ask.reviewers),
    ask.askedAt,
  );
}

function deleteAsk(sql: SqlStorage, runId: number, environment: string): void {
  sql.exec(
    "DELETE FROM ci_review_asks WHERE run_id = ? AND environment = ?",
    runId,
    environment,
  );
}

// ---- an environment's secrets ----

type SecretRow = {
  readonly name: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly valueBy: number | null;
};

const SECRET_COLUMNS =
  "name, created_at AS createdAt, updated_at AS updatedAt, " +
  "iif(updated_by_at = updated_at, updated_by, NULL) AS valueBy";

const secretOf = (r: SecretRow): Ci.SecretVal => ({
  ...r,
  valueBy: r.valueBy ?? undefined,
});

function selectSecret(
  sql: SqlStorage,
  environmentId: number,
  name: string,
): Ci.SecretVal | undefined {
  return sql
    .exec<SecretRow>(
      "SELECT " +
        SECRET_COLUMNS +
        " FROM ci_environment_secrets WHERE environment_id = ? AND name = ?",
      environmentId,
      name,
    )
    .toArray()
    .map(secretOf)[0];
}

function selectSecrets(
  sql: SqlStorage,
  environmentId: number,
  limit: number,
  offset: number,
): Ci.SecretVal[] {
  return sql
    .exec<SecretRow>(
      "SELECT " +
        SECRET_COLUMNS +
        " FROM ci_environment_secrets WHERE environment_id = ? ORDER BY name LIMIT ? OFFSET ?",
      environmentId,
      limit,
      offset,
    )
    .toArray()
    .map(secretOf);
}

/** At most `limit` of them as stored (sealed), for the job that's given them. */
function selectSealed(
  sql: SqlStorage,
  environmentId: number,
  limit: number,
): { readonly name: string; readonly value: string }[] {
  return sql
    .exec<{ name: string; value: string }>(
      "SELECT name, value FROM ci_environment_secrets WHERE environment_id = ? ORDER BY name LIMIT ?",
      environmentId,
      limit,
    )
    .toArray();
}

const countSecrets = (sql: SqlStorage, environmentId: number): number =>
  sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM ci_environment_secrets WHERE environment_id = ?",
      environmentId,
    )
    .one().n;

/** The first `limit` names of every environment's secrets. */
const selectSecretNames = (
  sql: SqlStorage,
  limit: number,
): (SavedNames.Change & {
  readonly environment: string;
  readonly name: string;
})[] =>
  sql
    .exec<{
      environment: string;
      name: string;
      at: number;
      byId: number | null;
    }>(
      "SELECT environment, name, updated_at AS at, iif(updated_by_at = updated_at, updated_by, NULL) AS byId FROM ci_environment_secrets ORDER BY environment_id, name LIMIT ?",
      limit,
    )
    .toArray();

/** Every environment's together. */
const countAllSecrets = (sql: SqlStorage): number =>
  sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM ci_environment_secrets")
    .one().n;

function putSecret(
  sql: SqlStorage,
  to: { readonly environmentId: number; readonly name: string },
  name: string,
  sealed: string,
  { now, by }: { readonly now: number; readonly by: number | null },
): void {
  sql.exec(
    "INSERT INTO ci_environment_secrets (environment_id, environment, name, value, created_at, updated_at, updated_by, updated_by_at) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?5) ON CONFLICT (environment_id, name) DO UPDATE SET " +
      "value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by, updated_by_at = excluded.updated_by_at",
    to.environmentId,
    to.name,
    name,
    sealed,
    now,
    by,
  );
}

function deleteSecret(
  sql: SqlStorage,
  environmentId: number,
  name: string,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM ci_environment_secrets WHERE environment_id = ? AND name = ? RETURNING name",
        environmentId,
        name,
      )
      .toArray().length > 0
  );
}

/** One environment's, as it's deleted; every one's (undefined), as the repository changes hands. */
function deleteSecrets(
  sql: SqlStorage,
  environmentId: number | undefined,
): void {
  if (environmentId === undefined)
    sql.exec("DELETE FROM ci_environment_secrets");
  else
    sql.exec(
      "DELETE FROM ci_environment_secrets WHERE environment_id = ?",
      environmentId,
    );
}

export type { AskVal as Ask };
export {
  selectSecretNames,
  askAgain,
  countAllSecrets,
  countSecrets,
  countWaiting,
  decide,
  deleteAsk,
  deleteSecret,
  deleteSecrets,
  insertAsk,
  insertReview as insert,
  leave,
  needNobody,
  putSecret,
  resetWaiting,
  selectAsks,
  selectOfRun,
  selectReview as select,
  selectSealed,
  selectSecret,
  selectSecrets,
  waitsIn,
};
