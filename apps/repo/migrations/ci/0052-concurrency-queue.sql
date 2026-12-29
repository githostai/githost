-- `concurrency: {queue: max}` (githost#1181): a place that stays in line when a newer one arrives, where the others give
-- way to it. The places there are all asked without it.
ALTER TABLE ci_concurrency ADD COLUMN stays INTEGER NOT NULL DEFAULT 0;
