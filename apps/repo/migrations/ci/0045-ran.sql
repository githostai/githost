-- When a job's machine was first heard from, by githost's own clock: what it used counts from here
-- (ci-charge-ops.ts). Null: it never was, and nothing of it counts.
ALTER TABLE ci_job_plans ADD COLUMN ran_at INTEGER;
-- A check's started_at can be the runner's own word, so one from before githost asked for its machine counts
-- from the ask. The phases are ci_job_plans_live's condition, without which its index isn't used.
UPDATE ci_job_plans SET ran_at = (
  SELECT MAX(c.started_at, ci_job_plans.sent_at) FROM ci_checks AS c WHERE c.check_id = ci_job_plans.job_id
)
WHERE phase = 'running' AND phase IN ('place', 'starting', 'running', 'stopping');
