-- The agents asleep on a Claude limit, by whose sign-in and until when. A query repeats the condition as it's written
-- here, or SQLite doesn't use it.
CREATE INDEX agent_listing_limit_waits ON agent_listing (incident_about, incident_until, account_id)
  WHERE incident_cause = 'limit' AND run_state = 'asleep' AND stopped_at IS NULL AND revoked_at IS NULL;
