-- Workflow jobs on people's own computers (githost#463; docs/contributing/ci-runner.md, "A job on a
-- person's computer").

-- The computers offered to this repository for workflows, by whoever both holds the computer and
-- administers the repository. The pump routes a `self-hosted` job by this list with no call out; the
-- computer's own queue keeps its list of repositories too, and decides (a computer that refuses is
-- taken off here). `os`, `arch`: as githostd last said when it was offered ("linux"/"macos",
-- "x64"/"arm64"). `forks`: runs of pull requests from forks may reach it too. `tried_at`: when the pump
-- last sent a job to it, so jobs take turns among the computers that match.
CREATE TABLE ci_computers (
  runner_id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  os TEXT NOT NULL CHECK (os IN ('linux', 'macos')),
  arch TEXT NOT NULL CHECK (arch IN ('x64', 'arm64')),
  forks INTEGER NOT NULL DEFAULT 0,
  offered_by INTEGER NOT NULL,
  offered_at INTEGER NOT NULL,
  tried_at INTEGER NOT NULL DEFAULT 0
);

-- What a `self-hosted` job asks of a computer, as the planner said when it was ready: JSON {os?, arch?}
-- (crates/workflow runs_on.rs Computer). Null: it runs in a Container. `computer_id`: the computer it
-- was last sent to, which alone may take it; and its name then, for its page and its log.
ALTER TABLE ci_job_plans ADD COLUMN computer_asks TEXT;
ALTER TABLE ci_job_plans ADD COLUMN computer_id TEXT;
ALTER TABLE ci_job_plans ADD COLUMN computer_name TEXT;
