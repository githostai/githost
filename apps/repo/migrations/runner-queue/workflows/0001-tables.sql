-- What a self-hosted computer does with workflow jobs (githost#463).
-- Its system and processor, and whether githostd takes workflow jobs and in what sandbox, as it last
-- reported them: written only when what it says changes; null where it hasn't said.
ALTER TABLE runner ADD COLUMN os TEXT CHECK (os IN ('linux', 'macos'));
ALTER TABLE runner ADD COLUMN arch TEXT CHECK (arch IN ('x64', 'arm64'));
ALTER TABLE runner ADD COLUMN workflows_refused TEXT;
ALTER TABLE runner ADD COLUMN workflows_sandbox TEXT;
-- The folders outside a job's own its jobs may also read, as its person listed them: a JSON array of
-- paths, each absolute or `~/…`, at most 20. Null: none.
ALTER TABLE runner ADD COLUMN workflow_read TEXT;
-- The repositories its person offered it to for workflow jobs, at most 50: a workflow job for any
-- other is refused. `forks` 1: pull requests from forks too.
CREATE TABLE workflow_repos (
  repo_id INTEGER PRIMARY KEY,
  full_name TEXT NOT NULL,
  forks INTEGER NOT NULL CHECK (forks IN (0, 1)),
  offered_by INTEGER NOT NULL,
  offered_at INTEGER NOT NULL
);
