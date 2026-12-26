-- The agents at work on an issue, by its name as `goal` has it (`owner/name#12`): who is on what's about a failing branch
-- (githost#1132). `goal` is what its live session is on, so an ordinary turn, sleep, status or spend doesn't touch this.
--
-- A query repeats the condition as written here, or SQLite doesn't use the index.
CREATE INDEX agent_listing_on_issue ON agent_listing (goal COLLATE NOCASE, account_id)
  WHERE goal IS NOT NULL AND goal_state = 'working' AND revoked_at IS NULL AND stopped_at IS NULL
  AND exhausted_at IS NULL;
