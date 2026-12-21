-- A run's calls of reusable workflows (githost#578; docs/contributing/ci-runner.md, "A call of a
-- reusable workflow").

-- The files an unfinished run calls, as they are at its commit: the planner reads them again at each
-- step, and a called job runs from its own. One row each, since together they may pass what a row
-- holds. Gone with the run's plan.
CREATE TABLE ci_plan_calls (
  run_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (run_id, path)
);

-- The call a job is part of, JSON as the planner said it (crates/workflow plan.rs CallOf): the calling
-- job, the called file, its inputs, and which of the caller's secrets it gets by which names. Null for
-- one of the run's own jobs.
ALTER TABLE ci_job_plans ADD COLUMN call TEXT;
