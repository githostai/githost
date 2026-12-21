-- What a self-hosted computer does with workflow jobs (githost#463).
-- Its system and processor, and why githostd takes no workflow jobs (null: it takes them), as it last
-- reported them: written only when what it says changes. No system and no reason: it never said.
ALTER TABLE runner ADD COLUMN os TEXT CHECK (os IN ('linux', 'macos'));
ALTER TABLE runner ADD COLUMN arch TEXT CHECK (arch IN ('x64', 'arm64'));
ALTER TABLE runner ADD COLUMN workflows_refused TEXT;
-- The repositories its person offered it to for workflow jobs, at most 50: a workflow job for any
-- other is refused.
CREATE TABLE workflow_repos (
  repo_id INTEGER PRIMARY KEY,
  full_name TEXT NOT NULL,
  offered_by INTEGER NOT NULL,
  offered_at INTEGER NOT NULL
);
