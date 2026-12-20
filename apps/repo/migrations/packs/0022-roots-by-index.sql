-- The packs aspect, version 22: two reads that went through every row of a table that only grows.
-- Reclaim asks, for each id its roots log names, whether a removal under way holds it
-- (REMOVAL_ROOTS). And whether a job other than this one is running or reported
-- (selectJobRunning, and the orphan sweep's keys): pack_jobs keeps every job.
CREATE INDEX commit_removals_held ON commit_removals (commit_oid)
WHERE state IN ('confirmed', 'clearing') AND commit_oid IS NOT NULL;
CREATE INDEX pack_jobs_open ON pack_jobs (job_id) WHERE state IN ('running', 'reported');
