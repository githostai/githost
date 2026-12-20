// The ci aspect's artifacts (migrations/ci). Only this module reads or writes
// ci_artifacts; ci-artifacts-ops.ts decides.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Ci from "./ci.ts";

/** An artifact's row, as stored. */
type ArtifactRow = {
  readonly artifactId: number;
  readonly repoId: number;
  readonly runId: number;
  readonly attempt: number;
  readonly jobId: number;
  readonly name: string;
  readonly bytes: number;
  readonly digest: string | null;
  readonly state: "uploading" | "ready" | "expired" | "failed" | "deleted";
  readonly overwrite: number;
  readonly uploadId: string | null;
  readonly reservationId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
};

const COLUMNS =
  "artifact_id AS artifactId, repo_id AS repoId, run_id AS runId, attempt, job_id AS jobId, " +
  "name, bytes, digest, state, overwrite, upload_id AS uploadId, " +
  "reservation_id AS reservationId, created_at AS createdAt, updated_at AS updatedAt, " +
  "expires_at AS expiresAt";

/** One artifact by id, in any state. */
function selectArtifact(
  sql: SqlStorage,
  artifactId: number,
): ArtifactRow | undefined {
  return sql
    .exec<ArtifactRow>(
      "SELECT " + COLUMNS + " FROM ci_artifacts WHERE artifact_id = ?",
      artifactId,
    )
    .toArray()[0];
}

/** How many artifacts run `runId` holds, uploading or ready (MAX_RUN_ARTIFACTS's count). */
function countRunArtifacts(sql: SqlStorage, runId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ci_artifacts WHERE run_id = ? AND state IN ('uploading', 'ready')",
      runId,
    )
    .one().n;
}

/** The ready artifacts named `name` in run `runId`, but `except`: what an upload would replace. */
function selectReadyNamed(
  sql: SqlStorage,
  runId: number,
  name: string,
  except: number,
): {
  readonly artifactId: number;
  readonly attempt: number;
  readonly bytes: number;
}[] {
  return sql
    .exec<{ artifactId: number; attempt: number; bytes: number }>(
      "SELECT artifact_id AS artifactId, attempt, bytes FROM ci_artifacts " +
        "WHERE run_id = ? AND state = 'ready' AND name = ? AND artifact_id != ?",
      runId,
      name,
      except,
    )
    .toArray();
}

/** Reserve an artifact's row, uploading. Its id. */
function insertArtifact(
  sql: SqlStorage,
  a: {
    readonly repoId: number;
    readonly runId: number;
    readonly attempt: number;
    readonly jobId: number;
    readonly name: string;
    readonly bytes: number;
    readonly digest: string | null;
    readonly overwrite: boolean;
    readonly reservationId: string | null;
    readonly now: number;
    readonly expiresAt: number;
  },
): number {
  return sql
    .exec<{ id: number }>(
      "INSERT INTO ci_artifacts (repo_id, run_id, attempt, job_id, name, bytes, digest, state, " +
        "overwrite, reservation_id, created_at, updated_at, expires_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?) RETURNING artifact_id AS id",
      a.repoId,
      a.runId,
      a.attempt,
      a.jobId,
      a.name,
      a.bytes,
      a.digest,
      a.overwrite ? 1 : 0,
      a.reservationId,
      a.now,
      a.now,
      a.expiresAt,
    )
    .one().id;
}

/** Note an uploading artifact's R2 multipart upload id; false when it isn't uploading or has one. */
function setUploadId(
  sql: SqlStorage,
  artifactId: number,
  uploadId: string,
  now: number,
): boolean {
  return (
    sql.exec(
      "UPDATE ci_artifacts SET upload_id = ?, updated_at = ? " +
        "WHERE artifact_id = ? AND state = 'uploading' AND upload_id IS NULL",
      uploadId,
      now,
      artifactId,
    ).rowsWritten > 0
  );
}

/** Move an artifact to `state`. */
function setState(
  sql: SqlStorage,
  artifactId: number,
  state: ArtifactRow["state"],
  now: number,
): void {
  sql.exec(
    "UPDATE ci_artifacts SET state = ?, updated_at = ? WHERE artifact_id = ?",
    state,
    now,
    artifactId,
  );
}

/** An artifact with its run's head, as the API shows it. */
type ShownRow = ArtifactRow & {
  readonly headOid: string | null;
  readonly headBranch: string | null;
};

/** The most artifacts a page asked by cursor walks: it may come back short, with a cursor to go on. */
const CURSOR_WALK = 1000;

/**
 * A page of listed artifacts (ready or expired, as GitHub lists them), newest first: the
 * repository's, or one run's, optionally of one name. `limit` rows from `offset`, or after a cursor,
 * each with its run's head; the total; how many artifacts were looked at; and where the next page
 * goes on, or null on the last page. The total is of the repository's newest `window`, in any
 * state, so what it reads stays the same however many were ever kept; a run's are all its own.
 * Only a first page counts it: the cursor carries it on, because clients read total_count on every
 * page (some stop once they hold that many), and counting it again would be most of what a later
 * page reads. A page by cursor walks at most CURSOR_WALK below it, so a name few artifacts have may
 * take several short pages to reach the end.
 */
function selectListed(
  sql: SqlStorage,
  f: { readonly runId: number | undefined; readonly name: string | undefined },
  limit: number,
  offset: number,
  window: number,
  after: Ci.ArtifactsAfter | undefined,
): {
  readonly total: number;
  readonly rows: ShownRow[];
  readonly looked: number;
  readonly next: Ci.ArtifactsAfter | null;
} {
  const walk = (below: number, most: number) =>
    sql
      .exec<{ id: number; listed: number }>(
        "SELECT artifact_id AS id, state IN ('ready', 'expired') AND (?1 IS NULL OR name = ?1) AS listed " +
          "FROM ci_artifacts WHERE artifact_id < ?3 " +
          (f.runId === undefined ? "" : "AND run_id = ?4 ") +
          "ORDER BY artifact_id DESC LIMIT ?2",
        f.name ?? null,
        most,
        below,
        ...(f.runId === undefined ? [] : [f.runId]),
      )
      .toArray();
  const page =
    after === undefined
      ? walk(Number.MAX_SAFE_INTEGER, window)
      : walk(after.before, CURSOR_WALK);
  const from = after === undefined ? offset : 0;
  const listed = page.filter((r) => r.listed === 1);
  const total = after === undefined ? listed.length : after.total;
  const shown = listed.slice(from, from + limit);
  const full = page.length === (after === undefined ? window : CURSOR_WALK);
  const before =
    listed.length > from + limit
      ? shown.at(-1)?.id
      : full
        ? page.at(-1)?.id
        : undefined;
  const rows = sql
    .exec<ShownRow>(
      "SELECT a.*, r.head_oid AS headOid, r.head_branch AS headBranch FROM (SELECT " +
        COLUMNS +
        " FROM ci_artifacts WHERE artifact_id IN (SELECT value FROM json_each(?))) a " +
        "LEFT JOIN ci_runs r ON r.run_id = a.runId ORDER BY a.artifactId DESC",
      JSON.stringify(shown.map((r) => r.id)),
    )
    .toArray();
  return {
    total,
    rows,
    looked: page.length,
    next: before === undefined ? null : { before, total },
  };
}

/** Run `runId`'s artifacts that are listed (ready or expired), at most `limit`. */
function selectOfRun(
  sql: SqlStorage,
  runId: number,
  limit: number,
): ArtifactRow[] {
  return sql
    .exec<ArtifactRow>(
      "SELECT " +
        COLUMNS +
        " FROM ci_artifacts WHERE run_id = ? AND state IN ('ready', 'expired') LIMIT ?",
      runId,
      limit,
    )
    .toArray();
}

/** Uploading or ready artifacts past their expiry, oldest first, at most `limit`. */
function selectDue(sql: SqlStorage, now: number, limit: number): ArtifactRow[] {
  return sql
    .exec<ArtifactRow>(
      "SELECT " +
        COLUMNS +
        " FROM ci_artifacts WHERE state IN ('uploading', 'ready') AND expires_at <= ? " +
        "ORDER BY expires_at LIMIT ?",
      now,
      limit,
    )
    .toArray();
}

/** When the next uploading or ready artifact expires; null for none. */
function selectNextExpiry(sql: SqlStorage): number | null {
  return sql
    .exec<{ t: number | null }>(
      // A state at a time: each is the index's first row, where MIN over both reads every live one.
      "SELECT MIN(t) AS t FROM (SELECT MIN(expires_at) AS t FROM ci_artifacts WHERE state = 'uploading' " +
        "UNION ALL SELECT MIN(expires_at) FROM ci_artifacts WHERE state = 'ready')",
    )
    .one().t;
}

/** A row as the API's value, with its run's head commit and branch. */
function valOf(
  row: ArtifactRow,
  run:
    | { readonly headOid: string | null; readonly headBranch: string | null }
    | undefined,
): Ci.ArtifactVal {
  return {
    headOid: run?.headOid ?? null,
    headBranch: run?.headBranch ?? null,
    repoId: row.repoId,
    artifactId: row.artifactId,
    runId: row.runId,
    attempt: row.attempt,
    jobId: row.jobId,
    name: row.name,
    bytes: row.bytes,
    digest: row.digest,
    state:
      row.state === "expired"
        ? "expired"
        : row.state === "ready"
          ? "ready"
          : "uploading",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
  };
}

/** Note job `jobId`'s step summary, `bytes` long, replacing any before it. */
function upsertSummary(
  sql: SqlStorage,
  jobId: number,
  bytes: number,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ci_summaries (job_id, bytes, at) VALUES (?, ?, ?) " +
      "ON CONFLICT (job_id) DO UPDATE SET bytes = excluded.bytes, at = excluded.at",
    jobId,
    bytes,
    now,
  );
}

/** How long job `jobId`'s step summary is; undefined when it stored none. */
function selectSummary(sql: SqlStorage, jobId: number): number | undefined {
  return sql
    .exec<{ readonly bytes: number }>(
      "SELECT bytes FROM ci_summaries WHERE job_id = ?",
      jobId,
    )
    .toArray()[0]?.bytes;
}

/** Run `runId`'s newest ready artifact of each name, of any attempt, newest first (download-artifact's). */
function selectRunNewest(
  sql: SqlStorage,
  runId: number,
): {
  artifactId: number;
  name: string;
  bytes: number;
  digest: string | null;
}[] {
  return sql
    .exec<{
      artifactId: number;
      name: string;
      bytes: number;
      digest: string | null;
    }>(
      "SELECT artifact_id AS artifactId, name, bytes, digest FROM ci_artifacts WHERE artifact_id IN " +
        "(SELECT MAX(artifact_id) FROM ci_artifacts WHERE run_id = ? AND state = 'ready' GROUP BY name) " +
        "ORDER BY artifact_id DESC",
      runId,
    )
    .toArray();
}

export type { ArtifactRow };
export {
  CURSOR_WALK,
  selectRunNewest,
  upsertSummary,
  countRunArtifacts,
  insertArtifact,
  selectArtifact,
  selectDue,
  selectListed,
  selectNextExpiry,
  selectOfRun,
  selectReadyNamed,
  setState,
  setUploadId,
  selectSummary,
  valOf,
};
