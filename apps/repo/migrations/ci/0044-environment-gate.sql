-- What a job waits for before it deploys (githost#579), and what it's given once it may.
--
-- An environment's secrets, sealed as the repository's are (0014). They go only to a job that names the
-- environment and has met its rules. Kept by the environment's id, which is never used again, so one
-- made anew under a deleted one's name has none.
CREATE TABLE ci_environment_secrets (
  environment_id INTEGER NOT NULL,
  -- As it was then, for the audit log's entries.
  environment TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (environment_id, name)
);

-- As the repository's own (0036): who set and removed each, never its value.
CREATE TRIGGER audit_ci_environment_secrets_ai AFTER INSERT ON ci_environment_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id, NULL,
    json_object('name', new.name, 'for', 'actions', 'environment', new.environment, 'updatedAt', new.updated_at) FROM repo;
END;

CREATE TRIGGER audit_ci_environment_secrets_au AFTER UPDATE ON ci_environment_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id,
    json_object('name', old.name, 'for', 'actions', 'environment', old.environment, 'updatedAt', old.updated_at),
    json_object('name', new.name, 'for', 'actions', 'environment', new.environment, 'updatedAt', new.updated_at) FROM repo;
END;

CREATE TRIGGER audit_ci_environment_secrets_ad AFTER DELETE ON ci_environment_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id,
    json_object('name', old.name, 'for', 'actions', 'environment', old.environment, 'updatedAt', old.updated_at), NULL FROM repo;
END;

-- The environment whose rules a job met, with those rules as they were, so they're looked at again as it
-- leaves for a machine (ci-reviews-again.ts), and the secrets it names there, by its own names. The id is
-- null where there was no environment of the name.
ALTER TABLE ci_job_plans ADD COLUMN environment TEXT;
ALTER TABLE ci_job_plans ADD COLUMN environment_id INTEGER;
ALTER TABLE ci_job_plans ADD COLUMN environment_rules TEXT;
ALTER TABLE ci_job_plans ADD COLUMN environment_secrets TEXT;

-- A job at its environment's rules: one row, so an approval is for that job of that attempt, at the
-- run's commit. `waiting` and `approved` are before it goes; `passed` once it went, its approval used
-- up; `dropped` when the environment was deleted under it; `ended` when the job ended first.
CREATE TABLE ci_reviews (
  job_id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  environment_id INTEGER NOT NULL,
  environment TEXT NOT NULL,
  asked_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN ('waiting', 'approved', 'rejected', 'passed', 'dropped', 'ended')
  ),
  -- Who approved or rejected it, when, and what they wrote.
  by_id INTEGER,
  by_owner_id INTEGER,
  by_act INTEGER,
  note TEXT NOT NULL DEFAULT '',
  decided_at INTEGER
);
CREATE INDEX ci_reviews_run ON ci_reviews (run_id, job_id);
-- Whom a run's jobs waiting at an environment asked for approval, until nothing waits there: the reviewers as
-- they were told, so the same ones hear that it's over.
CREATE TABLE ci_review_asks (
  run_id INTEGER NOT NULL,
  environment TEXT NOT NULL,
  -- [{kind, id}], as the environment's rules had them.
  reviewers TEXT NOT NULL,
  asked_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, environment)
) WITHOUT ROWID;
-- Those before it goes: an environment has at most 250 (ci-reviews-ops.ts).
CREATE INDEX ci_reviews_live ON ci_reviews (environment_id, job_id)
  WHERE state IN ('waiting', 'approved');
