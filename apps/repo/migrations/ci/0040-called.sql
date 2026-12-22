-- The workflows a run calls in other repositories (githost#578; docs/contributing/ci-runner.md, "A call
-- of a reusable workflow").

-- Why a called file couldn't be had, for its call to say; its source is empty then.
ALTER TABLE ci_plan_calls ADD COLUMN why TEXT;

-- Which files the run's latest attempt was read from in other repositories, and at which commits, JSON
-- [{uses, commit}]: kept with the run, for its page and for a re-run of some of its jobs.
ALTER TABLE ci_runs ADD COLUMN called TEXT NOT NULL DEFAULT '[]';
