-- The agents asleep for want of a Claude secret or sign-in that works, by account: what a save of one walks
-- (claude-saved-actor.ts). Few at a time, so a run told of anything else writes no row here.
CREATE INDEX agent_listing_claude_waits ON agent_listing (account_id)
  WHERE run_state = 'asleep' AND run_cause IN ('no-key', 'key-refused', 'credential');
