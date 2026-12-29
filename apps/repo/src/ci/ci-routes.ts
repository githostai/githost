// The ci aspect's routes within the repository's object `r<repoId>`: checks, statuses, and the reads
// of workflows, runs and jobs, run control (re-run, cancel), and the runner's side (logs, artifacts
// and caches join with their tables). Each: can() once (1), then the aspect's own rows in one
// transaction.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  report,
  runner,
  service,
  type Route,
} from "@githost/lib/route-table";
import { MAX_SKIP } from "@githost/lib/page-skip";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const read = [anonymous, principal, job, COLLAB];
const write = [principal, COLLAB];
/** The writes a job's token may make too, within its `permissions`: never secrets, variables or settings. */
const jobWrite = [principal, job, COLLAB];

/** The most commits of one repository here that an event's calls of its workflows may name. */
const MAX_COMMITS = 4;

/** A run's jobs, of a few attempts, that waited at an environment: each attempt has at most 256. */
const MAX_REVIEWS = 1024;

/**
 * A page of a run's jobs: the attempt's jobs read once for its counts (at most 256, MAX_JOBS), then at
 * most 100 shown, each with its plan, its summary and whether its run is held.
 */
const JOBS_PAGE_ROWS = { read: 256 + 100 * 6 + 10, written: 0 };

/**
 * Each run of the page asked for (at most 100), with its workflow, and each passed over to reach a
 * numbered page; with two filters or more, the 1,000 runs walked. A time is found by about 20 seeks for
 * each of its ends, in a repository of a million runs.
 */
const RUNS_PAGE_ROWS = {
  read: 10 + 2 * 22,
  written: 0,
  each: { read: 4, written: 0, most: MAX_SKIP + 100 },
};

/**
 * The most check runs one commit has: what the largest push makes, 100 workflow files of 256 jobs,
 * and the 1,000 that can be made by hand (ci-ops.ts).
 */
const COMMIT_CHECKS = 100 * 256 + 1000;

/**
 * Every job of the attempt is looked at (at most 256), and the mark is taken or settled, with the
 * run, the retention and the prune's alarm read beside it.
 */
const LOGS_CLAIM_ROWS = {
  read: 20,
  written: 2,
  each: { read: 1, written: 0, most: 256 },
};

/** What a run attempt's logs download says it does, latest attempt or a given one. */
const RUN_LOGS_SUMMARY =
  "A run attempt's logs as one ZIP (actions:read), built on the first download: the Repo's claim (1; 404 until every job of the attempt finished, or for a run or attempt the caller can't read), then, for the download that takes the mark, EngineDomain's /logs/zip, which the Container builds reading each job's log through its egress (1), and the Repo's built or release (1); then a 302 to a presigned R2 GET valid 60 s where R2's S3 credentials are set, else the ZIP streamed from one R2 get (1). 202 with Retry-After while another download builds it; 410 once its logs expired.";

/**
 * RepoService's ci routes: a run attempt's logs as one ZIP, and a job's log, read on the caller's
 * claims, and a running job's own calls on its report claims (each passed on by api).
 */
const CI_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/artifacts",
    accepts: [report],
    subrequests: 4,
    summary:
      "Start an artifact upload: the Repo's reserve, with every check (1), R2's createMultipartUpload (1), the Repo noting its id (1; on a failure, R2's abort in its place), and the repository's name for its url (the directory, 1). 201 {artifactId, uploadId, partSize, url, expiresAt}: url is the run page's artifact link, `<origin>/<owner>/<repo>/actions/runs/<run>/artifacts/<id>`, as GitHub's upload-artifact prints it.",
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/artifacts/:artifactId(\\d+)/parts/:n(\\d+)",
    accepts: [report],
    subrequests: 2,
    summary:
      "One part of an artifact's upload (x-githost-upload-id; part 1..10000, else 400; Content-Length required, else 411; past ARTIFACT_PART, 64 MiB, 413, before any call): the Repo's check that the upload is the artifact's own (1; 403 otherwise), then R2's uploadPart (1). {partNumber, etag}.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/artifacts/:artifactId(\\d+)/complete",
    accepts: [report],
    subrequests: 4,
    summary:
      "Complete an artifact's upload: {uploadId, parts}: the Repo's check (1), R2's complete (1, and 1 to look for it after a refusal), the Repo's complete at the size R2 stored (1; 400 for another size than declared). {id, size}.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/artifacts/:artifactId(\\d+)/abort",
    accepts: [report],
    subrequests: 3,
    summary:
      "Abandon an artifact's upload: {uploadId}: the Repo's check (1), R2's abort (1), the Repo marking it failed (1). 204.",
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/summary",
    accepts: [report],
    subrequests: 2,
    summary:
      "A job's step summary, markdown (Content-Length required, else 411; past MAX_SUMMARY, 1 MiB, 413, before any call): the Repo's check and note (1), then R2's put (1). 201.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/runs/:runId(\\d+)/artifacts",
    accepts: [report],
    subrequests: 1,
    summary:
      "The runner's view of its run's artifacts, or another run's its job may read: the Repo's (1), as it answers.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/artifacts/:artifactId(\\d+)/zip",
    accepts: [report],
    subrequests: 2,
    summary:
      "An artifact's ZIP for the runner's download-artifact (its own run's, or another's its job may read): the Repo's plan (1; 410 once expired), then R2's get (1), streamed with its Content-Length.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/artifacts/:artifactId(\\d+)/zip",
    accepts: read,
    subrequests: 2,
    summary:
      "An artifact's ZIP (actions:read): the Repo's plan (1; 410 once expired), then R2's get (1), streamed with its Content-Length, at most MAX_ARTIFACT (4 GiB less a part).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/jobs/:jobId(\\d+)/summary",
    accepts: read,
    subrequests: 2,
    summary:
      "A job's step summary, markdown (actions:read): the Repo's plan (1; 404 when it wrote none), then R2's get (1), with its Content-Length, at most MAX_SUMMARY (1 MiB).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/runs/:runId(\\d+)/logs",
    accepts: read,
    subrequests: 4,
    summary: RUN_LOGS_SUMMARY + " The run's latest attempt.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/runs/:runId(\\d+)/attempts/:attempt(\\d+)/logs",
    accepts: read,
    subrequests: 4,
    summary: RUN_LOGS_SUMMARY,
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/jobs/:jobId(\\d+)/log",
    accepts: read,
    subrequests: 2,
    summary:
      "A job's whole stored log, streamed raw with its Content-Length (at most LOG_MAX_BYTES, never buffered): the Repo's plan (actions:read; 404 none, 410 expired), then the engine's get.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/log/parts/:seq(\\d+)",
    accepts: [report],
    subrequests: 2,
    summary:
      "Live part `seq` of a running job's log (raw bytes; Content-Length required, else 411; past LOG_PART_MAX_BYTES, 1 MiB, 413, before any call): the Repo's part grant for the job, which counts the part, then the engine's put. 204.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/log",
    accepts: [report],
    subrequests: 3,
    summary:
      "A job's log, uploaded whole (raw bytes; Content-Length required, else 411; past LOG_MAX_BYTES 413, before any call): the Repo's log grant for the job, the engine's put, then the Repo records the size the engine answered. The job, its log `stored`.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/caches/lookup",
    accepts: [report],
    subrequests: 1,
    summary:
      "The cache entry a job would restore: {keys, version}: the key, then each restore key as a prefix looked up at the Repo across its scopes (the job's ref, the pull's base, the default branch). {hit, cacheId?, key?, scope?, size?}.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/caches/:cacheId(\\d+)",
    accepts: [report],
    subrequests: 2,
    summary:
      "A ready cache entry's bytes, streamed from R2 with its Content-Length, or the part a `Range: bytes=<first>-<last>` asks for (206; 416 past its end): the Repo's check that the job may read it (1), then R2's get (1).",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/caches",
    accepts: [report],
    subrequests: 3,
    summary:
      "Reserve a cache entry for {key, version, size}: the Repo reserves it against the plan (with its Tenant's call) and evicts oldest-first past the repository's cap, R2 starts a multipart upload, the Repo records it (on a failure, R2's abort in its place). 201 {cacheId, scope, uploadId, partSize}; 409 one being written or the run over, 413 past the cap or the plan.",
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/caches/:cacheId(\\d+)/parts/:n(\\d+)",
    accepts: [report],
    subrequests: 2,
    summary:
      "Part n of an entry's upload (x-githost-upload-id; Content-Length at most CACHE_PART, 64 MiB): the Repo's check (1), then R2's uploadPart (1). {partNumber, etag}.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/caches/:cacheId(\\d+)/complete",
    accepts: [report],
    subrequests: 4,
    summary:
      "Complete an entry's upload with its [{partNumber, etag, size, sha256}], the last two kept for restores to check by when every part has them: R2's complete (1, and 1 to look for it after a refusal), then the Repo marks it ready (settling its size) or failed (1), deleting the object it refused (1).",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/running/:jobId(\\d+)/caches/:cacheId(\\d+)/abort",
    accepts: [report],
    subrequests: 2,
    summary:
      "Abandon an entry's upload: the Repo releases its reservation (1), R2 aborts the multipart upload (1). 204.",
  },
];

const CI_ROUTES: readonly Route[] = [
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/places/free",
    accepts: [service(["repo"], "places")],
    subrequests: 0,
    summary:
      "The payer's Tenant says a place is free: this repository's jobs that wait for one ask again (ci/pump). 204.",
    // The pump's mark, armed.
    rows: { read: 10, written: 2 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)",
    accepts: [report],
    subrequests: 1,
    summary:
      "A running job's report of itself: {status, conclusion?, startedAt?, completedAt?, steps?}. Settles the job's run. A job an agent set going ends here, cancelled, once the agent was stopped (its home asked, 1). {cancel, token?}: stop when cancel; while the job runs, token is its own claims (its GITHUB_TOKEN).",
    // The job's end: its run's jobs, at most MAX_JOBS (256), settled once, its outputs summed
    // against their cap when it has some, and the merges at its head looked at again. 1,424 R /
    // 203 W measured on a 256-job run. A report of steps, or a start in a run already going, reads
    // none of the run's jobs: 39 R and 60 R at 8 jobs and at 64 (ci-reports.test.ts). A pass looks
    // back over at most 50 of its workflow's runs for failures it puts right (putRightBy).
    rows: { read: 1800, written: 260 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/log",
    accepts: [report],
    subrequests: 0,
    summary:
      "The grant the runner uploads a job's log under: {grant, scope, key, maxBytes}, a `log` grant that writes only `ci/<repo>/logs/<job id>`, for ten minutes. RepoService's POST /ci/:repoId/running/:jobId/log (ci-service.ts) takes it, with the bytes, to EngineService /logs/put.",
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/log/parts/:seq(\\d+)",
    accepts: [report],
    subrequests: 0,
    summary:
      "The grant the runner uploads live part `seq` of a running job's log under (409 once the job's whole log is stored or its attempt was superseded; 422 for seq at or past MAX_LOG_PARTS, 1000): {grant, scope, key, maxBytes}, a `log` grant that writes only `ci/<repo>/logs/<job id>/parts/<seq>`. The part is counted first (log_parts), so readers name it at once. RepoService's POST /ci/:repoId/running/:jobId/log/parts/:seq takes it, with the bytes, to EngineService /logs/put.",
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/log/stored",
    accepts: [report],
    subrequests: 0,
    summary:
      "That a job's log is stored: {bytes}, as the engine answered the put; RepoService's log upload calls it after the put, so the size is the engine's. The job, its log now `stored` with logExpiresAt.",
    rows: { read: 40, written: 10 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/artifacts",
    accepts: [report],
    subrequests: 1,
    summary:
      "Reserve an artifact for a job of its run's current attempt (else 409), main's artifactCreate: {name, size, digest?, retentionDays?, overwrite?}. The name 1..255 characters without \" : < > | * ? \\ / or line breaks, the size 1..MAX_ARTIFACT (4 GiB less a part), the retention 1 day or more (capped at the repository's), else 400; then the owner's storage plan, the Tenant's reserve (1; 403 past it, before anything is written); then at most MAX_RUN_ARTIFACTS (500) a run (409) and no ready artifact of the attempt by the name unless overwrite (409). Ci.ArtifactStarted: its id, run, R2 key, expiry, and ARTIFACT_PART (64 MiB).",
    // The run's artifacts counted against MAX_RUN_ARTIFACTS (500), and those of the name: two rows
    // each at most.
    rows: { read: 40 + 2 * 500, written: 11 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/artifacts/:artifactId(\\d+)/upload",
    accepts: [report],
    subrequests: 0,
    summary:
      "Note the R2 multipart upload RepoService started for an uploading artifact of the job: {uploadId}; 409 when it has one already. Ci.ArtifactUpload.",
    rows: { read: 30, written: 2 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/running/:jobId(\\d+)/artifacts/:artifactId(\\d+)/upload",
    accepts: [report],
    subrequests: 0,
    summary:
      "The open upload of an uploading artifact of the job, ?uploadId= its own (else 403), which RepoService puts a part to: Ci.ArtifactUpload. 404 for no such upload.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/artifacts/:artifactId(\\d+)/complete",
    accepts: [report],
    subrequests: 0,
    summary:
      "R2 completed the artifact's upload: {uploadId, size}, the size R2 stored. Another size than declared fails it (400), as does a ready artifact of the attempt by the name another job finished first without overwrite (409); a failed one's bytes are queued for deletion. Else ready, the owner's storage settled, and what it overwrites deleted. {id, size}.",
    // The ready ones of its name, which an overwrite replaces, each marked and settled: at most
    // MAX_RUN_ARTIFACTS (500) in a run.
    rows: { read: 40 + 2 * 500, written: 17 + 3 * 500 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/artifacts/:artifactId(\\d+)/abort",
    accepts: [report],
    subrequests: 0,
    summary:
      "RepoService aborted the artifact's upload: {uploadId}; the artifact failed, never listed. 204.",
    rows: { read: 30, written: 5 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/summary",
    accepts: [report],
    subrequests: 0,
    summary:
      "Note a job's step summary (of its run's current attempt, else 409): {bytes}, at most MAX_SUMMARY (1 MiB, else 413). {key}, where RepoService puts it.",
    rows: { read: 20, written: 4 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/running/:jobId(\\d+)/runs/:runId(\\d+)/artifacts",
    accepts: [report],
    subrequests: 0,
    summary:
      "The runner's view of a run's artifacts, for download-artifact (its own; another with actions: read, else 403; 404 for none): per name the newest ready one of any attempt, newest first. {artifacts: [{id, name, size, digest}]}.",
    // The run's ready artifacts, newest of each name: at most MAX_RUN_ARTIFACTS (500), two rows
    // each.
    rows: { read: 20 + 2 * 500, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/running/:jobId(\\d+)/artifacts/:artifactId(\\d+)/zip",
    accepts: [report],
    subrequests: 0,
    summary:
      "Where a ready artifact of the job's own run is, or of another with actions: read, for RepoService's one R2 get: {key, name, size}. 403 for one it may not read, 404 for none, 410 once expired.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/artifacts",
    accepts: read,
    subrequests: 1,
    summary:
      "Ready and expired artifacts, newest first (actions:read): ?run=<id> one run's (404 for none), ?name=, ?per_page= (30, at most 100), ?page= within the newest 10,000, or ?cursor=&total= (a page's `next`: the artifact to go on below, and the first page's total, given back as it is), which walks at most 1,000 and may come back short. The total is of the repository's newest 10,000. {total, artifacts: Ci.ArtifactVal[], next: Ci.ArtifactsAfter | null}.",
    // At most 100 shown, 4 rows each: its id, itself, its run, and its place in the order. And each
    // artifact looked at for the total, 1 row (one run's, 2: found by index, then sorted): the newest
    // MAX_SKIP, however many were kept; or by cursor, the at most 1,000 walked below it.
    rows: {
      read: 10 + 100 * 4,
      written: 0,
      each: { read: 2, written: 0, most: MAX_SKIP },
    },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/artifacts/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "One artifact, ready or expired (actions:read): Ci.ArtifactVal; 404 otherwise.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/artifacts/:id(\\d+)/zip",
    accepts: read,
    subrequests: 1,
    summary:
      "Where a ready artifact's bytes are, for RepoService's one R2 get (actions:read): {key, name, size}; 410 once expired, 404 for none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "DELETE",
    path: "/ci/artifacts/:id(\\d+)",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Delete an artifact (actions:write): gone from the API at once, its bytes queued for deletion and the owner's storage given back. 204; 404 for none.",
    rows: { read: 10, written: 11 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/checks",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Report a check run at a commit (checks:write): {name, headOid, status?, conclusion?, detailsUrl?, externalId?, startedAt?, completedAt?, output?}. 201 with Ci.CheckVal. A conclusion completes it. output.annotations: at most 50 (else 422), each checked (422), stored up to 1000 per check run and counted past it.",
    // As PATCH /ci/checks/:id: its annotations, and the merges at its head looked at again. 76 R /
    // 23 W measured.
    rows: { read: 1500, written: 260 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/suites/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "One check suite (checks:read through allows()): its status, conclusion and check count from its checks, GitHub's precedence. 404 none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/suites/:id(\\d+)/checks",
    accepts: read,
    subrequests: 1,
    summary:
      "A check suite's check runs, oldest first, by cursor (checks:read through allows()): the newest per name at the commit (filter=latest, the default) or every one (filter=all), with their count. 404 no such suite.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/suites",
    accepts: read,
    subrequests: 1,
    summary:
      "A commit's check suites, oldest first, at most MAX_COMMIT_SUITES (100) (checks:read through allows()).",
    // Each of the commit's suites (at most 100), and each check run they hold, a few rows each: one
    // commit's, never its history's. A rerun's older checks are walked too, to find those that
    // count, so the most is COMMIT_CHECKS for each attempt someone asked for, each rerun a write.
    rows: {
      read: 30 + 2 * 100,
      written: 0,
      each: { read: 4, written: 0, most: COMMIT_CHECKS },
    },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/checks/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary: "One check run (checks:read).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/checks/:id(\\d+)/annotations",
    accepts: read,
    subrequests: 1,
    summary:
      "A check run's stored annotations in the order they were made (checks:read): Ci.CheckAnnotations, a page by `cursor` and `limit` (at most 100) with the check run's commit, `total` stored and `dropped` (counted past the 1000 stored). 404 for no such check run.",
    // A page of at most 100.
    rows: { read: 10, written: 0, each: { read: 1, written: 0, most: 100 } },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/annotations",
    accepts: read,
    subrequests: 1,
    summary:
      "A commit's annotations (checks:read), those of its newest check run per name, only one file's with `path`: Ci.CommitAnnotations, at most 500, by path and line, each with its check run's name, kind, run and conclusion; `total` what those check runs store (every path) and `dropped` what they counted past their cap.",
    // Each annotation (at most 500, or with `path` every one the commit has, at most 1,000 a check
    // run), and each of the commit's newest check runs, for the totals. They are one commit's, never
    // its history's.
    rows: {
      read: 10,
      written: 0,
      each: { read: 4, written: 0, most: COMMIT_CHECKS * 1001 },
    },
  },
  {
    aspect: "ci",
    method: "PATCH",
    path: "/ci/checks/:id(\\d+)",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Update a check run (its creator, checks:write): status, conclusion, links, output. Its name and commit stay. output.annotations (at most 50) are appended to those it has, in the same transaction.",
    // Its annotations, at most MAX_ANNOTATIONS_PER_WRITE (50) a write, four rows each, and the
    // expired ones dropped, at most MAX_PER_CHECK (1,000); and when its rank moves, the merges at
    // its head looked at again, at most 20 auto-merges and 100 waiting pulls. 658 R / 203 W and
    // 1,024 R / 15 W measured.
    rows: { read: 1500, written: 260 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/checks",
    accepts: read,
    subrequests: 1,
    summary:
      "The newest check run per name at a commit (checks:read): by name, or with `order=state` failing first, then pending, then passing, each by name. Paged by `cursor` and `limit` (at most 100). `name`: only that name's newest run (GitHub's check_name), total 0 or 1.",
    // Each of the commit's newest check runs: those shown with their runs, all of them counted.
    rows: { read: 10, written: 0, each: { read: 6, written: 0, most: 5000 } },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/statuses/:oid",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Post a commit status (checks:write; tokens have no separate statuses permission yet): {state, context?, description?, targetUrl?}. 201 with Ci.StatusVal; at most 1000 per commit, every context together.",
    // The commit's statuses counted against MAX_STATUSES_PER_COMMIT (1,000), and the merges at its
    // head looked at again, at most 20 auto-merges and 100 waiting pulls. 991 R / 9 W measured at
    // the cap. The count reads an index entry for each status the commit has, usually a few: a
    // count kept in a row would be a write on every post, which costs more until a commit is near
    // the cap.
    rows: { read: 1300, written: 20 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/statuses",
    accepts: read,
    subrequests: 1,
    summary:
      "Every status posted at a commit, newest first, paged by `cursor` (checks:read); GET /ci/commits/:oid/status answers the newest per context.",
    // A status is its place in the index and its row.
    rows: { read: 10, written: 0, each: { read: 2, written: 0, most: 100 } },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/states",
    accepts: read,
    subrequests: 1,
    summary:
      "Each commit's rolled-up state over its check runs and statuses (checks:read): `oids`, 1 to 100 comma-separated commit ids. Ci.CommitState[] in their order; state null where nothing reported.",
    // Each commit asked for (at most MAX_COMBINED, 100) found by index, and each of its newest
    // check runs and statuses counted, and its failing ones joined for the canceled: each commit's
    // own, never its history's.
    rows: {
      read: 20 + 3 * 100,
      written: 0,
      each: { read: 3, written: 0, most: 100 * (COMMIT_CHECKS + 1000) },
    },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/status",
    accepts: read,
    subrequests: 1,
    summary:
      "The combined status at a commit (checks:read): its state over every context, and the first 100, failing first.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/rollup",
    accepts: read,
    subrequests: 1,
    summary:
      "A commit's checks rolled up (checks:read, Ci.Rollup): counts by status and conclusion over its newest check run per name, and by state over its newest status per context, with a page of `limit` (at most 100) from `cursor`: check runs by name, then statuses by context. `next` is c:<name> or s:<context>; 400 for a cursor that isn't one.",
    // Each of the commit's newest check runs and statuses: all counted by how they stand, those shown
    // with their runs.
    rows: {
      read: 10,
      written: 0,
      each: { read: 6, written: 0, most: COMMIT_CHECKS + 1000 },
    },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/workflows",
    accepts: read,
    subrequests: 1,
    summary:
      "The repository's workflows, by id, paged by `cursor`, with their count (actions:read): Ci.WorkflowVal, each registered by its first run.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/workflows/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary: "One workflow (actions:read).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/workflows/files/:file",
    accepts: read,
    subrequests: 1,
    summary:
      "One workflow by its file's name under .github/workflows (actions:read), read by its path's index: 404 when no run or read has registered one.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/workflows/jobs",
    accepts: read,
    subrequests: 2,
    summary:
      "The checks the default branch's workflows would make on a pull request, by name (actions:read): {names}, read from their files whether or not any has run. The engine's read of the files, and the planner. 503 while the files can't be read.",
    // The branch, the grant's live packs (kept few by repacking) and the workflows that are off.
    rows: { read: 60, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/workflows/:id(\\d+)/runs",
    accepts: read,
    subrequests: 1,
    summary:
      "One workflow's runs, newest first (actions:read): GET /ci/runs with `workflow` fixed.",
    rows: RUNS_PAGE_ROWS,
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/runs",
    accepts: read,
    subrequests: 1,
    summary:
      "Workflow runs, newest first (actions:read), filtered by `workflow`, `branch`, `event`, `head`, `actor` (an account id), `status` (a status or a conclusion), `createdFrom` and `createdTo` (epoch ms, inclusive) and `suite` (its check suite), with `total` kept by triggers (null with two filters or more, or either of the last two). " +
      "Paged by `cursor`: a page walks at most 1000 runs, so with two filters or more it may come back short with a `next`.",
    rows: RUNS_PAGE_ROWS,
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/runs/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary: "One workflow run, at its latest attempt (actions:read).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/runs/:id(\\d+)/jobs",
    accepts: read,
    subrequests: 1,
    summary:
      "A run's jobs at its latest attempt, in the order they were made (actions:read): Ci.CheckVal of kind job, paged by `cursor` (at most 100), with `total` (at most 256).",
    rows: JOBS_PAGE_ROWS,
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/jobs",
    accepts: read,
    subrequests: 1,
    summary:
      "A run's jobs at one attempt, as GET /ci/runs/:id/jobs (actions:read).",
    rows: JOBS_PAGE_ROWS,
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/jobs/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "One workflow job (actions:read): a Ci.CheckVal of kind job; an app's check run is 404 here.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/workflows/dispatches",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "A workflow_dispatch (actions:write): {workflow (a registered workflow's id, a file name under .github/workflows, or its path), ref (a branch or tag, not a sha), inputs (at most 25, 65,535 bytes as JSON)}. A dispatch the runner reads the workflow at, sent like any. 201 Ci.WorkflowDispatched; 404 no such workflow; 422 a sha, an unknown ref, a disabled workflow, one on the default branch known to have no such trigger, too many inputs.",
    rows: { read: 12, written: 12 },
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/workflows/enabled",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "A workflow on or off (actions:write): {workflow (as a workflow_dispatch names it), enabled}. Off, nothing starts it: no push, event, schedule, hand or re-run. Kept with it, and in the audit log, who did and when. Ci.WorkflowVal; 404 no such workflow.",
    // Its schedules started or stopped: at most MAX_SCHEDULES (50) a workflow, a few rows each. Its audit entry.
    rows: { read: 32 + 4 * 50, written: 16 + 4 * 50 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/rerun",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Re-run a finished run, every job (actions:write): a dispatch repeating the run's first, registered as the run's next attempt once it's planned. 201 Ci.Rerun {runId, attempt, dispatchId}; 409 while the run is going or a re-run of it waits; 422 a disabled workflow. While it waits, GET /ci/runs/:id shows it in `dispatch` (refused: the payer's CI minutes).",
    rows: { read: 30, written: 16 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/rerun-failed-jobs",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Re-run the latest attempt's failed, cancelled and timed-out jobs and the jobs that need them (actions:write); the rest keep their results. As /rerun; 422 when none failed.",
    // The run's jobs, at most MAX_JOBS (256), two rows each.
    rows: { read: 40 + 2 * 256, written: 16 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/jobs/:id(\\d+)/summary",
    accepts: read,
    subrequests: 1,
    summary:
      "Where a job's step summary is, for RepoService's download (actions:read through allows()): {key, size}. 404 while it wrote none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/jobs/:id(\\d+)/log/plan",
    accepts: read,
    subrequests: 1,
    summary:
      "A stored log's download plan, for RepoService's download (actions:read through allows()): {grant, scope, key, size}, a `log` grant that reads only the job's log. 404 while there's none, 410 once expired.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/jobs/:id(\\d+)/log/live",
    accepts: read,
    subrequests: 2,
    summary:
      "A running job's live log (actions:read through allows()): ?after=<part> (0), at most LIVE_PAGE (6) parts as one text, in one EngineService /logs/parts (none when there's nothing to read). {jobId, status, complete, parts, next, text}, main's live page: complete once the whole log is stored and every part was read. 410 once the log expired.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/jobs/:id(\\d+)/log",
    accepts: read,
    subrequests: 2,
    summary:
      "One range of a job's stored log (actions:read through allows(): no Tenant call where the floor reads it): ?from=<byte> (0), at most 1 MiB, one EngineService /logs/range. {text, from, next, size}: text cut at a character, next the byte the following range starts at, or null at the end. 404 while the job has no log, 410 once it expired, 416 for from past its end.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/logs/claim",
    whileStopped: true,
    accepts: read,
    subrequests: 1,
    summary:
      "Where the latest attempt's logs ZIP stands, for RepoService's download (actions:read through allows()): Ci.RunLogs, built {key, bytes}, building {retryAfter}, or build: this caller took the mark, with the jobs whose logs are stored, a `log` grant naming exactly their keys and the ZIP's, and the token that settles it. 404 until every job of the attempt finished, or with no logs; 410 once they expired. A building mark past BUILD_TIMEOUT_MS is taken over.",
    rows: LOGS_CLAIM_ROWS,
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/claim",
    whileStopped: true,
    accepts: read,
    subrequests: 1,
    summary: "As /ci/runs/:id/logs/claim, for one attempt.",
    rows: LOGS_CLAIM_ROWS,
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/built",
    whileStopped: true,
    accepts: read,
    subrequests: 1,
    summary:
      "{token, bytes}: the ZIP the claim's build wrote, marked built when the token still holds the mark (actions:read). Ci.RunLogsBuilt.",
    // The attempt's jobs whose logs it holds, at most MAX_JOBS (256).
    rows: LOGS_CLAIM_ROWS,
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/release",
    whileStopped: true,
    accepts: read,
    subrequests: 1,
    summary:
      "{token}: the claim's build failed; the mark is let go when the token still holds it, so the next download builds (actions:read). 204.",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/caches/lookup",
    accepts: [report],
    subrequests: 0,
    summary:
      "actions/cache's lookup for a running job: {keys (1..10), version (64 hex)}; the key exactly, then each as a prefix, newest first, in the job's own ref, its pull's base branch, then the default branch. Ci.CacheLookup {hit}, with what each part of it hashes to.",
    // A restore key's prefix walks at most 256 of its matches, and for one that matches more, the
    // 64 newest entries made (CiCachesSql.selectHit): 223 R at 200 entries, 280 R at 2,000 and at
    // 10,000, all matching. Only a prefix matching more than 256 with none among the 64 newest walks
    // its whole range, an index entry each, at most MAX_CACHE_ENTRIES (10,000).
    rows: { read: 50 + 2 * 10_000, written: 4 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/caches",
    accepts: [report],
    subrequests: 1,
    summary:
      "Reserve an entry in the job's own ref: {key, version, size}. The Tenant's cache-entry reserve (1, 403 past the plan), then the repository's cap: the least recently used evicted (their R2 delete queued), or 413. 409 for a key and version the ref has. Ci.CacheReserved {cacheId, key, scope, maxParts, partSize}.",
    // The bytes and entries held, a row each, at most MAX_CACHE_ENTRIES (10,000); and the least
    // recently used it evicts to make room, at most EVICT_BATCH (1,000), three rows read and five
    // written each. 10,046 R / 7 W measured at the cap, and 5,049 R / 5,011 W evicting a batch.
    rows: { read: 50 + 10_000 + 3 * 1000, written: 20 + 5 * 1000 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/running/:jobId(\\d+)/caches/:cacheId(\\d+)",
    accepts: [report],
    subrequests: 0,
    summary:
      "May the job download entry :cacheId (ready, in a ref it reads)? Ci.CacheObject {id, key, size} for RepoService's R2 get; 404 otherwise.",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/caches/:cacheId(\\d+)/upload",
    accepts: [report],
    subrequests: 0,
    summary:
      "{uploadId}: RepoService's multipart upload of the job's own entry, recorded once. Ci.CacheObject.",
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/caches/:cacheId(\\d+)/part",
    accepts: [report],
    subrequests: 0,
    summary:
      "{uploadId, part}: may RepoService upload part `part` (1 to the parts reserved, else 413) of this upload (403 for another's id)? Ci.CachePart.",
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/caches/:cacheId(\\d+)/complete",
    accepts: [report],
    subrequests: 0,
    summary:
      "{uploadId, size, parts?: [{size, sha256}]}: the size R2 holds once completed, and what its parts hash to, which must add up to it. Ready, its bytes settled with the Tenant, at the size reserved; else failed, its hold released, and {remove: true} for RepoService to delete it. Ci.CacheDone.",
    rows: { read: 20, written: 9 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/running/:jobId(\\d+)/caches/:cacheId(\\d+)/abort",
    accepts: [report],
    subrequests: 0,
    summary:
      "{uploadId}: the upload failed; its hold released. Ci.CacheObject, for RepoService to abort the R2 upload.",
    rows: { read: 20, written: 9 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/caches",
    accepts: read,
    subrequests: 1,
    summary:
      "GitHub's actions/caches (actions:read): ?ref, ?key (a prefix), ?sort (created_at, last_accessed_at, size_in_bytes), ?direction, ?limit (at most MAX_PAGE), ?offset. Ci.Caches.",
    // Every entry counted for total_count, a row each, at most MAX_CACHE_ENTRIES (10,000); and a
    // page of at most 100. 10,101 R measured at the cap.
    rows: { read: 10 + 10_000 + 2 * 100, written: 0 },
  },
  {
    aspect: "ci",
    method: "DELETE",
    path: "/ci/caches",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Delete the ready entries with ?key (and ?ref) (actions:write): at most 1000 a call, their R2 delete and their bytes' release queued. Ci.CachesDeleted {deleted, remaining}; 404 when none matches.",
    // The entries of the key found and counted, two rows each, at most MAX_CACHE_ENTRIES (10,000);
    // and those deleted, at most EVICT_BATCH (1,000). 20,003 R measured at the cap.
    rows: { read: 20 + 2 * 10_000 + 3 * 1000, written: 20 + 5 * 1000 },
  },
  {
    aspect: "ci",
    method: "DELETE",
    path: "/ci/caches/:cacheId(\\d+)",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Delete one ready entry (actions:write). Ci.CachesDeleted; 404 when there's none.",
    rows: { read: 10, written: 11 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/caches/usage",
    accepts: read,
    subrequests: 1,
    summary:
      "The bytes and count the cache holds (actions:read). Ci.CacheUsage.",
    // Every entry held, a row each: at most MAX_CACHE_ENTRIES (10,000). 10,001 R measured at the
    // cap.
    rows: { read: 10 + 10_000, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/caches/policy",
    accepts: read,
    subrequests: 1,
    summary:
      "The repository's cache cap in bytes (actions:read; GitHub's usage-policy): MAX_CACHE_BYTES until set. Ci.CachePolicy.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/caches/policy",
    accepts: write,
    subrequests: 1,
    summary:
      "{bytes}: set the cache cap, 1 to MAX_CACHE_BYTES (settings:write; an administrator, where it's archived), else 422. Ci.CachePolicy.",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/secrets/public-key",
    accepts: write,
    subrequests: 1,
    summary:
      "The repository's sealed-box public key (secrets:write; GitHub's actions/secrets/public-key), made on first use: Ci.SecretsKey {keyId, key}. 503 without DATA_KEYS.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/secrets",
    accepts: write,
    subrequests: 1,
    summary:
      "The repository's secrets, names and dates only (secrets:write): ?limit (at most MAX_PAGE) and ?offset, by name. Ci.Secrets {totalCount, secrets}.",
    // Counted whole for total_count, and a page: at most MAX_SECRETS (100).
    rows: { read: 10 + 2 * 100, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/organization-secrets",
    accepts: write,
    subrequests: 3,
    summary:
      "Its organization's Actions secrets that reach its jobs, names and dates only (secrets:write): ?limit (at most MAX_PAGE) and ?offset, by name. Codespaces.Reaching, none for a person's repository. can() (1), whose the repository is in the directory (1), the organization's keys object (1).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/secrets/:name",
    accepts: write,
    subrequests: 1,
    summary:
      "One secret's name and dates (secrets:write): Ci.SecretVal; 404 when there's none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/secrets/:name",
    accepts: write,
    subrequests: 1,
    summary:
      "Keep a secret, sealed under DATA_KEYS (secrets:write): {value} in clear, or {encrypted_value, key_id} sealed to the public key as gh sends it. 201 when new, 204 when replaced; 422 for a name GitHub refuses, a value past 48 KB, or past 100 secrets; 503 without DATA_KEYS.",
    // Counted against MAX_SECRETS (100).
    // The secret, and its audit entry, which triggers write (tests/system/org-removed.test.ts: 17 and 15).
    rows: { read: 10 + 100, written: 16 },
  },
  {
    aspect: "ci",
    method: "DELETE",
    path: "/ci/secrets/:name",
    accepts: write,
    subrequests: 1,
    summary: "Delete a secret (secrets:write). 204; 404 when there's none.",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/environments/:name/secrets",
    accepts: write,
    subrequests: 1,
    summary:
      "An environment's secrets, names and dates only (secrets:write), as /ci/secrets. 404 when there's no such environment.",
    rows: { read: 10 + 2 * 100, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/environments/:name/secrets/:secret",
    accepts: write,
    subrequests: 1,
    summary: "One of them, its name and dates (secrets:write): Ci.SecretVal.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/environments/:name/secrets/:secret",
    accepts: write,
    subrequests: 1,
    summary:
      "Keep a secret of an environment's (secrets:write), sent and answered as PUT /ci/secrets/:name: only a job that names the environment and has met its rules is given it. Where the environment has rules, only an administrator's: 403 for anyone else.",
    // Its audit entry with it, measured (GITHOST_ROW_METER=1).
    rows: { read: 30 + 100, written: 25 },
  },
  {
    aspect: "ci",
    method: "DELETE",
    path: "/ci/environments/:name/secrets/:secret",
    accepts: write,
    subrequests: 1,
    summary:
      "Delete a secret of an environment's (secrets:write). 204; 404 when there's none. Where the environment has rules, only an administrator's: 403 for anyone else.",
    // Its audit entry with it, measured (GITHOST_ROW_METER=1).
    rows: { read: 30, written: 17 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/environments",
    accepts: write,
    subrequests: 1,
    summary:
      "What each environment holds, by name: Ci.EnvironmentsHeld, its secrets' and its variables' names and never a value (secrets:write and variables:read, and a role here). Those that hold nothing are left out.",
    // At most MAX_NAMES (1000) of each, and one more to say there are.
    rows: { read: 10 + 2 * 1001, written: 0 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/environments/:name/variables",
    accepts: write,
    subrequests: 1,
    summary:
      "An environment's variables (variables:read, and a role here), as /ci/variables. 404 when there's no such environment.",
    rows: { read: 12 + 2 * 100, written: 0 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/environments/:name/variables",
    accepts: write,
    subrequests: 1,
    summary:
      "Create one (variables:write), as POST /ci/variables: only a job that names the environment, has met its rules and is given secrets gets it. 422 past 100 variables or 256 KB in all; 404 for no such environment. Where the environment has rules, only an administrator's: 403 for anyone else.",
    // Its audit entry with it, measured (GITHOST_ROW_METER=1).
    rows: { read: 70 + 2 * 100, written: 22 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/environments/:name/variables/:variable",
    accepts: write,
    subrequests: 1,
    summary:
      "One of them (variables:read, and a role here): Ci.VariableVal; 404 when there's none.",
    rows: { read: 12, written: 0 },
  },
  {
    aspect: "ci",
    method: "PATCH",
    path: "/ci/environments/:name/variables/:variable",
    accepts: write,
    subrequests: 1,
    summary:
      "Update or rename one (variables:write), as PATCH /ci/variables/:name. Where the environment has rules, only an administrator's: 403 for anyone else.",
    // Its audit entry with it, measured (GITHOST_ROW_METER=1).
    rows: { read: 30 + 100, written: 19 },
  },
  {
    aspect: "ci",
    method: "DELETE",
    path: "/ci/environments/:name/variables/:variable",
    accepts: write,
    subrequests: 1,
    summary:
      "Delete one (variables:write). 204; 404 when there's none. Where the environment has rules, only an administrator's: 403 for anyone else.",
    // Its audit entry with it, measured (GITHOST_ROW_METER=1).
    rows: { read: 30, written: 15 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/variables",
    accepts: write,
    subrequests: 1,
    summary:
      "The repository's configuration variables (variables:read, and a role here): ?limit (at most MAX_PAGE) and ?offset, by name. Ci.Variables {totalCount, variables}.",
    // Counted whole for total_count, and a page of at most 100: at most MAX_VARIABLES (500).
    rows: { read: 10 + 500 + 100, written: 0 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/variables",
    accepts: write,
    subrequests: 1,
    summary:
      "Create a variable (variables:write): {name, value}. 201; 409 when it exists; 422 for a name GitHub refuses, a value past 48 KB, past 500 variables or 256 KB in all.",
    // Counted against MAX_VARIABLES (500), and their bytes summed against the repository's cap.
    rows: { read: 10 + 2 * 500, written: 4 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/variables/:name",
    accepts: write,
    subrequests: 1,
    summary:
      "One variable (variables:read, and a role here): Ci.VariableVal; 404 when there's none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "PATCH",
    path: "/ci/variables/:name",
    accepts: write,
    subrequests: 1,
    summary:
      "Update a variable (variables:write): {name?, value?}, a name renaming it. 204; 404 when there's none; 409 onto another; 422 as a create's.",
    // The others' bytes summed against the repository's cap: at most MAX_VARIABLES (500).
    rows: { read: 10 + 500, written: 4 },
  },
  {
    aspect: "ci",
    method: "DELETE",
    path: "/ci/variables/:name",
    accepts: write,
    subrequests: 1,
    summary: "Delete a variable (variables:write). 204; 404 when there's none.",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/retention",
    accepts: write,
    subrequests: 1,
    summary:
      "The repository's CI log retention (members:admin, as GitHub's admin-only read): Ci.LogRetention {days, maxDays}, DEFAULT_RETENTION_DAYS until set.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/retention",
    accepts: write,
    subrequests: 1,
    summary:
      "Set the CI log retention (members:admin): {days}, 1 to MAX_RETENTION_DAYS, else 422. Applies to logs and logs ZIPs already stored; a shortened one arms ci/prune at once, which deletes the expired ones a batch a step (one EngineService /logs/delete each, in the queue, not here). Ci.LogRetention.",
    // The setting, and ci/prune armed for the oldest kept log or ZIP, found by index: 9 read and 4
    // written measured, however many are kept.
    rows: { read: 12, written: 6 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/computers",
    accepts: write,
    subrequests: 1,
    summary:
      "The computers offered to this repository for workflow jobs (members:admin; githost#463): [Ci.Computer], at most 20.",
    rows: { read: 10 + 20, written: 0 },
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/computers/:runnerId",
    accepts: write,
    subrequests: 1,
    summary:
      "Offer a computer for this repository's workflow jobs: {ownerId, name, os, arch}, else 422. members:admin, as a person on their own full credential: an agent or a fine-grained token is 403. The computer's own queue is asked first, by its page, and decides. In the audit log here and at the computer's owner. Ci.Computer.",
    rows: { read: 16, written: 8 },
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/computers/:runnerId/name",
    accepts: [service(["repo"], "computer-name")],
    subrequests: 0,
    summary:
      "{name}: what a computer offered here is called now, from its own queue, acting for its owner. 204, and nothing changed for one that isn't offered here or is another owner's. 422 without a name.",
    rows: { read: 10, written: 2 },
  },
  {
    aspect: "ci",
    method: "DELETE",
    path: "/ci/computers/:runnerId",
    accepts: write,
    subrequests: 1,
    summary:
      "Take a computer off this repository's workflow jobs (members:admin, agents included: it only narrows). 204, whether or not it was offered. The jobs it holds here end, cancelled, 20 at most. In the audit log here and at the computer's owner.",
    rows: { read: 12, written: 8 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/computer-jobs/:jobId(\\d+)/take",
    accepts: [runner],
    subrequests: 7,
    summary:
      "A person's computer takes a workflow job sent to it (its runner claims, passed on by api's POST /api/runner/ci/take): the job, whole, as crates/runner one.rs JobReq, with its secrets opened now (the repository's secrets object, 1), its GITHUB_TOKEN and its report claims made here, and the agent that set it going asked first (its home, 1), whether whoever offered the computer administers this repository now (1), and whether whoever set it going can push here now (2). 403 for a job sent to another computer, or one taken off since; a computer whose person administers the repository no more is taken off, its jobs end, and this one goes to another. 409 for one that's over, no longer waits to be taken, or was set going by someone who can't push here.",
    rows: { read: 60, written: 14 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/pull-target",
    accepts: write,
    subrequests: 1,
    summary:
      "Whether pull_request_target runs (members:admin, which is administration: write): Ci.PullTarget {allowed, held, workflows}, the default branch's workflow files that ask for it. A public repository holds its runs until it's allowed.",
    // The default branch's workflows that ask for pull_request_target, through their listeners: at
    // most the 100 workflow files the engine reads, a few rows each.
    rows: { read: 10 + 3 * 100, written: 0 },
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/pull-target",
    accepts: write,
    subrequests: 1,
    summary:
      "Allow pull_request_target, or stop allowing it (members:admin): {allowed}, else 422. As of the next pull event. Ci.PullTarget.",
    // As the GET, after the setting is written.
    rows: { read: 10 + 3 * 100, written: 4 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/lends",
    accepts: write,
    subrequests: 1,
    summary:
      "Whether the owner's other repositories may call this one's workflows while it isn't public (members:admin; githost#578): Ci.Lends {allowed}, no until an administrator says so.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/lends",
    accepts: write,
    subrequests: 1,
    summary:
      "Let the owner's other repositories call this one's workflows, or stop (members:admin): {allowed}, else 422. As of the next run that calls one. In the audit log. Ci.Lends.",
    rows: { read: 20, written: 12 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/lend",
    accepts: [service(["repo"], "workflows")],
    subrequests: 1 + MAX_COMMITS + 1,
    summary:
      "In a repository whose workflows a run of another of its owner's calls (its object, planning the run): {from: {repoId, ownerId, visibility}, uses}, at most 20. {files}: each at the commit its ref names now, or why not. Only for the same owner's, no more widely read than this one, and, unless it's public, while its setting (PUT /ci/lends) says so, and never to one that's still its agent's own, which the owner's Tenant says (1); the same words whether that or no such repository. One a branch or tag names is lent while whoever moved that ref last may change workflows, or it's the default branch's own. The engine's read of each commit (at most 4) and of the default branch's.",
    // Each call's ref, its last move and its act, and the grant's live packs at each read (kept few by repacking).
    rows: { read: 10 + 20 * 6, written: 0 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/job/rate",
    accepts: [job],
    subrequests: 1,
    summary:
      "Charge one API request to the job whose token (GITHUB_TOKEN) this is: {meter, late?}. Its RateState, 1,000 an hour of each of core and graphql and an account's write limits; a refused request isn't counted, a late charge (a conditional read that wasn't a 304) never refused. 401 once the job has ended or its run was run again.",
    // The job's hour, and at most ENDED_DROPPED (4) other jobs' ended hours dropped, two rows each.
    rows: { read: 30, written: 4 + 4 * 2 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/jobs/:id(\\d+)/rerun",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Re-run one job of its run's latest attempt and the jobs that need it (actions:write). As /rerun; 404 for a job of an earlier attempt.",
    // The run's jobs, at most MAX_JOBS (256), two rows each.
    rows: { read: 40 + 2 * 256, written: 16 },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/approve",
    accepts: write,
    subrequests: 1,
    summary:
      "Approve a run that waits for approval, a fork's whose author can't write here (actions:write, not limited to some paths; never the change's author or their own agents): its approval recorded, whoever was told it waits told it no longer does, and its next attempt dispatched as a re-run. 201 {runId, attempt, dispatchId}; 403 when it has no pending approval or the approver is the author's side.",
    rows: { read: 70, written: 22 },
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/runs/:id(\\d+)/reviews",
    accepts: read,
    subrequests: 1,
    summary:
      "The environments a run's jobs wait at, each with its rules, what stands there now and whether the caller may approve, and every approval and rejection so far (actions:read): Ci.Reviews.",
    // Every job of every attempt that named an environment with rules, and who set the run going.
    rows: {
      read: 60,
      written: 0,
      each: { read: 3, written: 0, most: MAX_REVIEWS },
    },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/reviews",
    accepts: write,
    subrequests: 1,
    summary:
      "Ci.ReviewDecision → Ci.Reviews: approve or reject the run's jobs that wait at these environments, all of them or none. Only a reviewer the environment names, never a workflow, nor an agent for a run on its own line; 403 says which. 422 where nothing waits. An approved job goes at the run's next step; a rejected one fails, with the note.",
    // A rejected job ends as any does: its check run, its events and its run's state.
    rows: {
      read: 200,
      written: 40,
      each: { read: 40, written: 20, most: MAX_REVIEWS },
    },
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/cancel",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Cancel a run (actions:write): its runner stops at its next job report ({cancel: true}), and a re-run still waiting to start is dropped. 202 Ci.RunVal with cancelRequested; 409 for a finished run.",
    // Each of the run's jobs (at most MAX_JOBS, 256) stopped, with its check and events, and the
    // run settled once. 5,351 R / 684 W measured on a 256-job run.
    rows: { read: 100 + 25 * 256, written: 20 + 3 * 256 },
  },
  {
    aspect: "ci",
    method: "DELETE",
    path: "/ci/runs/:id(\\d+)",
    accepts: jobWrite,
    subrequests: 1,
    summary:
      "Delete a finished run (actions:write): gone from the API at once and in the audit log, its artifacts, logs and summaries deleted in the queue (ci/drop-run). Its check runs stay at their commit. 204; 403 for a run still going or about to run again; 404 for none.",
    // Measured at 24 read and 24 written before the caller's check and the alarm, half of them the
    // run's totals and the audit entry. Its items are the attempts whose logs ZIP was downloaded.
    rows: {
      read: 40,
      written: 28,
      each: { read: 3, written: 1, most: 100 },
    },
  },
];

export { MAX_COMMITS, CI_ROUTES, CI_SERVICE_ROUTES };
