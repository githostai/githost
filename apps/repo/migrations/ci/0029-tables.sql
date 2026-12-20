-- The ci aspect's checks and statuses (design/repo.md, ci): what apps, agents and workflow jobs report
-- at a commit, read by the merge gate (CiSql.checkStates) and the checks pages.

-- A check suite: one per creator at a commit (GitHub's one per app), grouping its check runs.
CREATE TABLE ci_suites (
  suite_id INTEGER PRIMARY KEY AUTOINCREMENT,
  head_oid TEXT NOT NULL,
  head_branch TEXT,
  creator_id INTEGER NOT NULL,
  creator_owner_id INTEGER,
  run_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX ci_suites_head ON ci_suites (head_oid, creator_id, suite_id);

-- A check run. kind `check`: an app's or agent's; kind `job`: a workflow's job (its run, attempt,
-- key and steps). The newest per (head, name) is the one that counts.
CREATE TABLE ci_checks (
  check_id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('check', 'job')),
  run_id INTEGER,
  attempt INTEGER,
  job_key TEXT,
  needs TEXT,
  suite_id INTEGER NOT NULL,
  head_oid TEXT NOT NULL,
  head_branch TEXT,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  conclusion TEXT,
  steps TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  creator_id INTEGER NOT NULL,
  creator_owner_id INTEGER,
  details_url TEXT,
  external_id TEXT,
  output_title TEXT,
  output_summary TEXT,
  output_text TEXT,
  annotations INTEGER NOT NULL DEFAULT 0,
  annotations_dropped INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- A workflow job's claims permissions (design/repo.md, ci): what its `permissions:` asked, capped to
  -- what a job's claims carry (lib's capPerms), as JSON. NULL takes the default, contents and metadata
  -- read, as GitHub's restricted default GITHUB_TOKEN.
  perms TEXT,
  -- Job logs (ci-logs-ops.ts): a job's log is stored whole in the engine's bucket, at
  -- `ci/<repo>/logs/<job id>`, once its runner uploads it. The row keeps its size and when it was
  -- stored, which is all a read needs to bound its ranges and to say when the log expires.
  log_bytes INTEGER,
  log_at INTEGER,
  -- When ci/prune deleted a job's log from the bucket: the row keeps log_at and log_bytes, so a read
  -- still says "expired" rather than "no log", and the prune doesn't select it again.
  log_gone_at INTEGER,
  -- Live logs (ci-logs-ops.ts). While a job runs, its runner uploads its log in numbered parts, each
  -- at `ci/<repo>/logs/<job id>/parts/<seq>`, and a reader pages through them. The row keeps how many
  -- parts there are (one past the highest seq uploaded), which is all a read needs to name the next
  -- page's keys, and all ci/drop-parts needs to delete them once the whole log is stored.
  log_parts INTEGER NOT NULL DEFAULT 0,
  -- Annotations expire as a log does: the repository's retention after the last of them were stored, by
  -- this object's clock (retention/retention-ops.ts deletes them, a page a step). completed_at is what
  -- the caller says, so it isn't counted from.
  annotations_at INTEGER,
  -- When they began to go. The count stays, so a read says they expired, and a retention lengthened
  -- since doesn't promise them. Annotations stored after that begin again.
  annotations_gone_at INTEGER,
  -- A job a re-run carries over keeps its log (ci-dispatch-ops.ts insertRerunJobs). Its row names the
  -- job whose stored log it shows, `log_of`, and copies that log's size and times, so nothing is
  -- copied in the bucket and a read is still one key. Null: its own.
  log_of INTEGER,
  -- Who posted a check run or a status through the API, by login as they posted it: a required check
  -- whose rule wants githost's runner is blocked by such a report (required_check_source), and the
  -- blocker's hint names whoever reported it. Null for the runner's own jobs, a workflow's token,
  -- and rows from before this was kept.
  reporter_login TEXT,
  -- The job-cause aspect: why a job ended, when it ended for a reason of its own rather than its steps'
  -- (MECHANISMS.md §7), kept on ci's row of it: a name from the one causes table (ci.ts CI_CAUSES until
  -- packages/lib/src/causes.ts holds it). Null: its steps decided. The sentence for people is the
  -- check run's output.
  cause TEXT
);

CREATE INDEX ci_checks_head ON ci_checks (head_oid, name, check_id);

CREATE INDEX ci_checks_suite ON ci_checks (suite_id, check_id);

-- A run's jobs, by attempt, in the order they were made.
CREATE INDEX ci_checks_run ON ci_checks (run_id, attempt, check_id);

-- Logs stored and not yet deleted, oldest first: a prune step's batch is one index range.
CREATE INDEX ci_checks_log_kept ON ci_checks (log_at)
  WHERE log_at IS NOT NULL AND log_gone_at IS NULL;

-- A commit status: append-only, the newest per (oid, context) counts.
CREATE TABLE ci_statuses (
  status_id INTEGER PRIMARY KEY AUTOINCREMENT,
  oid TEXT NOT NULL,
  context TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('error', 'failure', 'pending', 'success')),
  description TEXT,
  target_url TEXT,
  creator_id INTEGER NOT NULL,
  creator_owner_id INTEGER,
  created_at INTEGER NOT NULL,
  reporter_login TEXT
);

CREATE INDEX ci_statuses_oid ON ci_statuses (oid, context, status_id);

-- What counts at a commit, kept on every write so every read is an index walk however many times a
-- check reran or a status was posted: the newest check run per (head, name) and the newest status per
-- (oid, context), each with its rank (0 failing, 1 pending, 2 passing), so the failing come first.
CREATE TABLE ci_check_latest (
  head_oid TEXT NOT NULL,
  name TEXT NOT NULL,
  check_id INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  PRIMARY KEY (head_oid, name)
) WITHOUT ROWID;

CREATE INDEX ci_check_latest_rank ON ci_check_latest (head_oid, rank, name);

CREATE TABLE ci_status_latest (
  oid TEXT NOT NULL,
  context TEXT NOT NULL,
  status_id INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  PRIMARY KEY (oid, context)
) WITHOUT ROWID;

CREATE INDEX ci_status_latest_rank ON ci_status_latest (oid, rank, context);

-- A workflow run. `attempt` is its latest; each attempt's jobs keep their own attempt number.
-- `pulls` is a JSON array of the pull numbers whose head it ran at.
CREATE TABLE ci_runs (
  run_id INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id INTEGER NOT NULL,
  run_number INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  title TEXT,
  event TEXT NOT NULL,
  head_oid TEXT NOT NULL,
  head_branch TEXT,
  actor_id INTEGER NOT NULL,
  actor_owner_id INTEGER,
  triggering_actor_id INTEGER NOT NULL,
  triggering_actor_owner_id INTEGER,
  -- What set its latest attempt going (acts): a re-run's is caused by the attempt's before it.
  act INTEGER NOT NULL,
  status TEXT NOT NULL,
  conclusion TEXT,
  suite_id INTEGER NOT NULL,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  approved_by_id INTEGER,
  approved_by_owner_id INTEGER,
  approved_at INTEGER,
  -- Why its latest attempt's jobs get no secrets and a read-only token, as its page says it.
  no_secrets TEXT,
  pulls TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  -- The cancel-why aspect: why a run was canceled, kept on ci's row of it, so its page can say. `canceled_why` is
  -- 'asked' (canceled_by_id, and its owner for an agent: who asked; null for a workflow's token),
  -- 'replaced' (canceled_for_run: the newer run of its concurrency group that took its place) or
  -- 'group' (the merge group it ran for went). The first reason given stands.
  canceled_why TEXT CHECK (canceled_why IN ('asked', 'replaced', 'group')),
  canceled_by_id INTEGER,
  canceled_by_owner_id INTEGER,
  canceled_for_run INTEGER,
  -- The approvers aspect: whom a run held for approval told (JSON account ids), kept on ci's row of it,
  -- so its approval tells the same people that it no longer waits for them. Null for a run that never
  -- waited.
  approvers TEXT,
  UNIQUE (workflow_id, run_number)
);

-- The runs list is newest first, filtered by at most one of these keys at a time through its index
-- (CiSql.selectRuns): each filter's page is one index range, and the others filter a bounded window.
CREATE INDEX ci_runs_workflow ON ci_runs (workflow_id, run_id);

CREATE INDEX ci_runs_branch ON ci_runs (head_branch, run_id);

CREATE INDEX ci_runs_event ON ci_runs (event, run_id);

CREATE INDEX ci_runs_status ON ci_runs (status, run_id);

CREATE INDEX ci_runs_conclusion ON ci_runs (conclusion, run_id);

CREATE INDEX ci_runs_head ON ci_runs (head_oid, run_id);

-- The runs list's actor filter, and its totals kept by triggers, so GET /ci/runs answers `total`
-- from one row and never counts runs. A total is kept for the whole list and for each single
-- filter (CiRunsSql.runTotal); two filters or more have none. Runs are never deleted, and only a
-- run's status and conclusion change after it's made.

-- The runs a person or agent started, newest first (GET /ci/runs?actor=).
CREATE INDEX ci_runs_actor ON ci_runs (actor_id, run_id);

CREATE TRIGGER ci_run_counts_ai AFTER INSERT ON ci_runs BEGIN
  INSERT INTO ci_run_counts (dim, value, n) VALUES
    ('', '', 1),
    ('workflow', CAST(new.workflow_id AS TEXT), 1),
    ('event', new.event, 1),
    ('head', new.head_oid, 1),
    ('actor', CAST(new.actor_id AS TEXT), 1),
    ('status', new.status, 1)
  ON CONFLICT (dim, value) DO UPDATE SET n = n + 1;
  INSERT INTO ci_run_counts (dim, value, n)
    SELECT 'branch', new.head_branch, 1 WHERE new.head_branch IS NOT NULL
  ON CONFLICT (dim, value) DO UPDATE SET n = n + 1;
  INSERT INTO ci_run_counts (dim, value, n)
    SELECT 'conclusion', new.conclusion, 1 WHERE new.conclusion IS NOT NULL
  ON CONFLICT (dim, value) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER ci_run_counts_status AFTER UPDATE OF status ON ci_runs
  WHEN old.status IS NOT new.status BEGIN
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'status' AND value = old.status;
  INSERT INTO ci_run_counts (dim, value, n) VALUES ('status', new.status, 1)
  ON CONFLICT (dim, value) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER ci_run_counts_conclusion AFTER UPDATE OF conclusion ON ci_runs
  WHEN old.conclusion IS NOT new.conclusion BEGIN
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'conclusion' AND value = old.conclusion;
  INSERT INTO ci_run_counts (dim, value, n)
    SELECT 'conclusion', new.conclusion, 1 WHERE new.conclusion IS NOT NULL
  ON CONFLICT (dim, value) DO UPDATE SET n = n + 1;
END;

-- The ci aspect's dispatches (design/repo.md, ci): what an event or a person asked the runner to do,
-- kept until the runner takes it. `ci/dispatch` sends what's due, a few a step, and backs off while no
-- runner takes it.

-- A dispatch. `body` is the runner's wire Dispatch (JSON) without its actor's login, which is read
-- when it's sent. `event_id` is the event that made it ("e<seq>"), so recording one twice makes one.
CREATE TABLE ci_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  event_id TEXT UNIQUE,
  body TEXT NOT NULL,
  actor_id INTEGER,
  -- The act that asked for it (acts).
  act INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'refused', 'failed', 'cancelled')),
  tries INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER,
  sent_at INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  -- The run's actor is an account and, for an agent, its owner: both recorded with the dispatch.
  actor_owner_id INTEGER,
  -- Re-runs (ci-control-ops.ts): a dispatch made to run a run again names it, so a run's pending
  -- re-run is one index seek, and a run's first dispatch (whose body a re-run repeats) is found
  -- through its registration by run.
  rerun_of INTEGER,
  -- The merge queue group a dispatch runs for, by its ref (a re-run of its runs too), so a group
  -- that's rebuilt, removed or landed finds what it started in one index range
  -- (CiDispatchOps.groupGone).
  group_ref TEXT
);

-- What's due: pending rows by next_at (state is part of the key, so the walk reads only pending ones).
CREATE INDEX ci_dispatches_due ON ci_dispatches (state, next_at);

CREATE INDEX ci_dispatches_rerun ON ci_dispatches (rerun_of, created_at) WHERE rerun_of IS NOT NULL;

-- Dispatches sent and not yet registered, by when: the in-flight cap counts the recent ones
-- (ci-dispatch-ops.ts MAX_IN_FLIGHT) without walking every dispatch ever sent.
CREATE INDEX ci_dispatches_sent ON ci_dispatches (sent_at) WHERE state = 'sent';

CREATE INDEX ci_dispatches_group ON ci_dispatches (group_ref) WHERE group_ref IS NOT NULL;

-- A commit's dispatches, so a watch on a commit can tell builds not made yet from a commit that
-- starts none (ci-commit-sql.ts).
CREATE INDEX ci_dispatches_sha ON ci_dispatches (json_extract(body, '$.sha'));

-- The one queued ci/dispatch: its due time, so a dispatch made while one is queued for no later
-- queues nothing more. The receiver clears it first.
CREATE TABLE ci_dispatch_armed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER NOT NULL
);

-- The ci aspect's registrations (design/repo.md, ci): a run the runner registered for a dispatch's
-- workflow, once. Registering the same (dispatch, workflow) again answers the same run, so a runner
-- that retries makes no second one.
CREATE TABLE ci_registrations (
  dispatch_id TEXT NOT NULL,
  workflow_path TEXT NOT NULL,
  run_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  -- A registration names the attempt its dispatch runs (a re-run's dispatch registers the run again
  -- for its next attempt), so a dispatch's claims reach that attempt's jobs only: a superseded
  -- attempt's runner can't report, log or take tokens for the next one's.
  attempt INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (dispatch_id, workflow_path)
) WITHOUT ROWID;

CREATE INDEX ci_registrations_run ON ci_registrations (run_id, created_at);

-- `dim` is the filter ('' for the whole list) and `value` its value as text.
CREATE TABLE ci_run_counts (
  dim TEXT NOT NULL,
  value TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (dim, value)
) WITHOUT ROWID;

INSERT INTO ci_run_counts (dim, value, n) VALUES ('', '', 0);

-- A run attempt's logs as one ZIP (ci-logs-ops.ts, ci-logs-sql.ts), built on its first download
-- and kept in the engine's bucket at `ci/<repo>/logs-zip/<run>/<attempt>`, a key that never
-- changes once built. This row is the attempt's mark: none (no row), building (a download took it
-- at `started_at`, and only its `token` settles it), or built (`bytes` long, at `built_at`). A
-- building mark past its timeout is taken again, so a download that died mid-build holds nothing.
CREATE TABLE ci_logs_zips (
  run_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('building', 'built')),
  token TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  bytes INTEGER,
  built_at INTEGER,
  PRIMARY KEY (run_id, attempt)
) WITHOUT ROWID;

-- Logs ZIPs by the time they expire from (built, else started: a dead build's partial object), so
-- a prune step's batch of them is one index range too. A pruned ZIP's row is deleted.
CREATE INDEX ci_logs_zips_at ON ci_logs_zips (coalesce(built_at, started_at));

-- Log retention (ci-retention-ops.ts). The repository's retention, in days (GitHub's
-- artifact-and-log-retention), one row once set; none reads as the default. A log or logs ZIP is
-- expired once its time plus the retention as it is now has passed, and ci/prune deletes the
-- expired ones' bytes from the engine's bucket, a bounded batch a step.
CREATE TABLE ci_retention (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  days INTEGER NOT NULL
);

-- The one queued ci/prune: its due time, so storing a log while one is queued for no later queues
-- nothing more. The receiver clears it first.
CREATE TABLE ci_prune_armed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER NOT NULL
);

-- Check-run annotations (GitHub's `output.annotations`), a line of a file a check run has something
-- to say about. Appended across a check run's writes (CiOps), at most MAX_PER_CHECK stored per
-- check run; past it they're counted in ci_checks.annotations_dropped, not stored.
-- ci_checks.annotations counts the stored ones.
CREATE TABLE ci_annotations (
  annotation_id INTEGER PRIMARY KEY AUTOINCREMENT,
  check_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  start_column INTEGER,
  end_column INTEGER,
  level TEXT NOT NULL CHECK (level IN ('notice', 'warning', 'failure')),
  title TEXT,
  message TEXT NOT NULL,
  raw_details TEXT
);

-- A check run's annotations in the order they were made: a page of them is one index range.
CREATE INDEX ci_annotations_check ON ci_annotations (check_id, annotation_id);

-- A check run's annotations on one file (a commit's, filtered by `path`): one index range per check.
CREATE INDEX ci_annotations_path ON ci_annotations (check_id, path, annotation_id);

-- `concurrency:` groups (ci-concurrency-ops.ts). A group is held by at most one running and one
-- pending run or job, per repository, case-insensitive, shared by runs and jobs. A row is a run's
-- place (kind 'run', id its run id) or a job's (kind 'job', id its check id); `cancel` marks a
-- running one a newer arrival with cancel-in-progress replaced. Rows of finished runs and jobs are
-- dropped when their group is next looked at.
CREATE TABLE ci_concurrency (
  kind TEXT NOT NULL,
  id INTEGER NOT NULL,
  run_id INTEGER NOT NULL,
  grp TEXT NOT NULL,
  label TEXT NOT NULL,
  state TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);

CREATE INDEX ci_concurrency_grp ON ci_concurrency (grp, state);

-- A run's or a job's places by its run, let go when they're over.
CREATE INDEX ci_concurrency_run ON ci_concurrency (run_id);

-- Actions secrets and configuration variables (ci-secrets-ops.ts). A secret's value is kept sealed
-- under DATA_KEYS (webhooks-seal.ts, its own HKDF use), never in clear, and leaves only in a run's
-- registration answer to its runner. A variable is configuration, readable by readers and sent in
-- each dispatch's `vars`. The repository's sealed-box key pair (GitHub's
-- actions/secrets/public-key) is one row, its private key sealed as a secret is.
CREATE TABLE ci_secrets (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE ci_variables (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE ci_secrets_key (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  key_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL
);

-- The dependency cache (actions/cache; ci-caches-ops.ts). An entry is one archive at `ci/r<repo
-- id>/caches/<id>` in the packs bucket, written by an R2 multipart upload its runner drives a part at
-- a time through RepoService. Its row says its scope (the ref it was written from), key, version and
-- size, its upload while it's `uploading`, the Tenant reservation its bytes settle, and when it was
-- last used, which eviction goes by. Entries are immutable: a key that exists in a scope with that
-- version isn't written again.
CREATE TABLE ci_caches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  version TEXT NOT NULL,
  size INTEGER NOT NULL,
  status TEXT NOT NULL,
  run_id INTEGER,
  job_id INTEGER,
  upload_id TEXT,
  reservation_id TEXT,
  created_at INTEGER NOT NULL,
  accessed_at INTEGER NOT NULL
);

CREATE INDEX ci_caches_lookup ON ci_caches (scope, version, key, status);

CREATE INDEX ci_caches_lru ON ci_caches (status, accessed_at);

-- The repository's cache cap (GitHub's usage policy): absent, MAX_CACHE_BYTES.
CREATE TABLE ci_cache_policy (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  max_bytes INTEGER NOT NULL
);

-- Workflow run artifacts (ci-artifacts-ops.ts). A job of a run's current attempt uploads an
-- artifact as one R2 multipart upload at `ci/<repo>/artifacts/<id>`, which RepoService drives;
-- the row is reserved first, with every check, and is ready once the upload completes at the
-- size it declared. A run holds at most 500 uploading or ready artifacts.
--
-- state: uploading (reserved, its multipart upload open), ready (listed and downloadable),
-- expired (listed, its bytes gone), failed (an upload that didn't complete; never listed),
-- deleted (gone from the API; its bytes deleted).
CREATE TABLE ci_artifacts (
  artifact_id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  run_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  job_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  digest TEXT,
  state TEXT NOT NULL CHECK (state IN ('uploading', 'ready', 'expired', 'failed', 'deleted')),
  overwrite INTEGER NOT NULL DEFAULT 0,
  -- R2's multipart upload id, set once RepoService started the upload.
  upload_id TEXT,
  -- The owner's storage reservation, settled when the upload completes.
  reservation_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- A run's artifacts: the 500 count, a name's clash, the run's list.
CREATE INDEX ci_artifacts_run ON ci_artifacts (run_id, state, name);

-- The repository's list, newest first, and the expiry sweep's batch, oldest first.
CREATE INDEX ci_artifacts_state ON ci_artifacts (state, expires_at);

-- A job's step summary (GITHUB_STEP_SUMMARY), at most 1 MiB of markdown, at
-- `ci/<repo>/summaries/<job id>`: one row once its runner stored one, the latest kept.
CREATE TABLE ci_summaries (
  job_id INTEGER PRIMARY KEY,
  bytes INTEGER NOT NULL,
  at INTEGER NOT NULL
);

-- What a running job's GITHUB_TOKEN has used of the API this hour (docs/api/rate-limits.md). Kept
-- here, where the job is known to be live, rather than at an account: a job has none. A row is swept
-- once its hour has passed, so the table holds only recent jobs.
CREATE TABLE ci_job_rates (
  job_id INTEGER PRIMARY KEY,
  -- The hour's end, epoch seconds.
  reset INTEGER NOT NULL,
  core INTEGER NOT NULL,
  graphql INTEGER NOT NULL,
  -- Writes in the hour, and in the minute that ends at minute_reset (epoch seconds).
  writes INTEGER NOT NULL,
  minute_reset INTEGER NOT NULL,
  minute_writes INTEGER NOT NULL
);

CREATE INDEX ci_job_rates_reset ON ci_job_rates (reset);

-- The events that run the default branch's workflows (`schedule`, `issues`, `issue_comment`),
-- and a workflow disabled.

-- What the default branch's workflow files listen for, as ci/learn last read them: a workflow's
-- `types` for an event (JSON), null for every one. An event nobody listens for costs one lookup.
CREATE TABLE ci_listeners (
  event TEXT NOT NULL,
  path TEXT NOT NULL,
  types TEXT,
  PRIMARY KEY (event, path)
) WITHOUT ROWID;

-- The default branch's schedules, each with its next run. `timezone` is '' for UTC. Its actor is who
-- last changed it, as GitHub's, or null for one nobody can answer for (a job pushed it), which never
-- runs; `next_at` is null then, while its workflow is disabled, or when no date it names ever comes.
CREATE TABLE ci_schedules (
  path TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  actor_id INTEGER,
  actor_owner_id INTEGER,
  -- The push that set it (acts), and every run it makes.
  act INTEGER NOT NULL,
  next_at INTEGER,
  PRIMARY KEY (path, cron, timezone)
) WITHOUT ROWID;

CREATE INDEX ci_schedules_due ON ci_schedules (next_at) WHERE next_at IS NOT NULL;

-- One row: the commit the two tables above were read at, and the ref_log row that put it there. The
-- default branch's pushes after that row are read in order, so a schedule is its own pusher's, never a
-- later one's. `start_to`: read the branch as of that row instead, its new schedules the act
-- `start_act`'s (0 for nobody's): another branch was made the default, or its history wasn't read. 1 in a fork until its
-- parent's workflows are read; when a person or an agent last did something here (to the day); when the
-- one queued ci/schedule is due.
CREATE TABLE ci_default_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  learned TEXT,
  read_to INTEGER NOT NULL DEFAULT 0,
  start_to INTEGER,
  start_act INTEGER NOT NULL DEFAULT 0,
  inherited INTEGER NOT NULL DEFAULT 0,
  active_at INTEGER,
  armed INTEGER
);

INSERT INTO ci_default_state (id) VALUES (1);

-- The ci aspect's workflows and runs (design/repo.md, ci). A run's jobs are ci_checks rows of kind
-- `job`, with its run_id and attempt.

-- A workflow file the repository has run: registered the first time a run is made from it. Beside
-- `disabled_manually`, GitHub's other reasons one is disabled: a schedule in a public repository nobody
-- has touched for 60 days, and one a fork brought with it.
CREATE TABLE ci_workflows (
  workflow_id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'disabled_manually', 'disabled_inactivity', 'disabled_fork')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- What each of the default branch's workflows asks to be started by, as ci/learn last read it: JSON,
  -- [[event, its types or null], ...]. Which of them start anything here is worked out when it's read
  -- (ci-asks.ts), so an event githost learns to fire needs no new push. '[]' for a workflow the default
  -- branch doesn't have.
  asks TEXT NOT NULL DEFAULT '[]'
);

-- Each job in a container of its own, and the Repo deciding which go next (ci-step-ops.ts,
-- ci-pump-ops.ts).

-- What an unfinished run goes on with, from when it's registered until its last job is over: its
-- file's source and the contexts it was planned with (JSON), read again at every step. `trusted`:
-- whether its jobs may have the repository's secrets, settled once. `held`: it waits for its
-- concurrency group, so nothing of it starts.
CREATE TABLE ci_plans (
  run_id INTEGER PRIMARY KEY,
  attempt INTEGER NOT NULL,
  path TEXT NOT NULL,
  source TEXT NOT NULL,
  github TEXT NOT NULL,
  inputs TEXT NOT NULL,
  branch TEXT,
  trusted INTEGER NOT NULL,
  held INTEGER NOT NULL DEFAULT 0,
  tries INTEGER NOT NULL DEFAULT 0
);

-- A job as the planner made it, and where it is:
--   waiting    for the jobs it needs
--   group      for its concurrency group
--   place      for one of the payer's places
--   starting   it has a place, and its container is asked for until it reports
--   running    it reported
--   stopping   over, its container not yet stopped: it keeps its place until it is
--   over
-- `needs` and `secrets` are what the planner said when it was ready: the names it reads, none until
-- then, or the JSON string "all", written when the file reads them without saying which. A run's rows outlive it, cut to what a partial re-run needs of them.
CREATE TABLE ci_job_plans (
  job_id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  file_id TEXT NOT NULL,
  matrix TEXT NOT NULL,
  strategy TEXT NOT NULL,
  late INTEGER NOT NULL DEFAULT 0,
  phase TEXT NOT NULL CHECK (phase IN ('waiting', 'group', 'place', 'starting', 'running', 'stopping', 'over')),
  needs TEXT NOT NULL DEFAULT '{}',
  secrets TEXT NOT NULL DEFAULT '[]',
  continues INTEGER NOT NULL DEFAULT 0,
  outputs TEXT NOT NULL DEFAULT '{}',
  -- When it got its place; when its container was first asked for; when to ask again, or to try its
  -- stop again; when it was last heard from; when it was told to stop.
  placed_at INTEGER,
  sent_at INTEGER,
  next_at INTEGER,
  seen_at INTEGER,
  cancel_at INTEGER,
  tries INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  -- The Container size a job's `runs-on` names (`runs-on: [githost, standard-4]`), as the planner said
  -- when it was ready (crates/workflow runs_on.rs). Null: the default (apps/engine runner-start.ts
  -- DEFAULT_INSTANCE).
  instance TEXT
);

CREATE INDEX ci_job_plans_run ON ci_job_plans (run_id, job_id);

-- The jobs the pump has something to do with: those in flight, so a walk of them is never history.
CREATE INDEX ci_job_plans_live ON ci_job_plans (phase, job_id)
  WHERE phase IN ('place', 'starting', 'running', 'stopping');

-- The one queued ci/pump's due time (null: none is), and whether the payer's Tenant was last told of
-- any job here, so it's told once more when there are none.
CREATE TABLE ci_pump (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER,
  told INTEGER NOT NULL DEFAULT 0
);

INSERT INTO ci_pump (id) VALUES (1);

-- `pull_request_target` allowed (ci-target-ops.ts). One row once an admin has set it; none reads
-- as not allowed, which holds its runs in a public repository (GitHub's default since December
-- 2026). A private repository runs them whatever it says.
CREATE TABLE ci_pull_target (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  allowed INTEGER NOT NULL
);
