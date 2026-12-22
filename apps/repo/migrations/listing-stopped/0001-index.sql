-- The agents that ran here, or were stopped, and aren't at work: what GET /agents/listing?sort=stopped
-- reads, newest change first. Its last session ended (run_last), someone stopped it, its budget is
-- spent, or something nobody chose stopped it, which leaves its session asleep. One asleep between turns
-- isn't in it, nor one githost never ran, so an ordinary sleep and wake writes neither index.
--
-- A query repeats the condition as written here, or SQLite doesn't use the index.
CREATE INDEX agent_listing_stopped ON agent_listing (changed_at, account_id)
  WHERE revoked_at IS NULL AND (run_last IS NOT NULL OR stopped_at IS NOT NULL
    OR exhausted_at IS NOT NULL OR incident_cause IS NOT NULL);

-- The same of those an agent made (agents' ids start at 2^30): what an agent reads of its own.
CREATE INDEX agent_listing_stopped_made ON agent_listing (creator_id, changed_at, account_id)
  WHERE creator_id >= 1073741824 AND revoked_at IS NULL AND (run_last IS NOT NULL OR stopped_at IS NOT NULL
    OR exhausted_at IS NOT NULL OR incident_cause IS NOT NULL);
