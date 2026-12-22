-- A saved sign-in Claude turned away is a wait of its own (causes.ts, sign-in-refused). A partial index's
-- condition can't be altered, so it's made again with that cause in it.
DROP INDEX agent_listing_claude_waits;
CREATE INDEX agent_listing_claude_waits ON agent_listing (account_id)
  WHERE run_state = 'asleep' AND run_cause IN ('no-key', 'key-refused', 'sign-in-refused', 'credential');
