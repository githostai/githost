-- When a job's machine was first heard from, by githost's own clock: what it used counts from here
-- (ci-charge-ops.ts). Null: it never was, and nothing of it counts.
ALTER TABLE ci_job_plans ADD COLUMN ran_at INTEGER;
UPDATE ci_job_plans SET ran_at = (SELECT started_at FROM ci_checks WHERE check_id = job_id) WHERE phase = 'running';
