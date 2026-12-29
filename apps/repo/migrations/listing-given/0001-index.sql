-- Every agent whose session, or whose start that waits, is on an issue, by its name as `goal` has it (`owner/name#12`): the
-- issue's page says who that is, so nobody gives it to a second one (githost#1194). Wider than agent_listing_on_issue,
-- which has only those at work: one that can't go on, or that somebody stopped, is on it all the same.
--
-- A query repeats the condition as written here, or SQLite doesn't use the index.
CREATE INDEX agent_listing_given ON agent_listing (goal COLLATE NOCASE, account_id)
  WHERE goal IS NOT NULL AND revoked_at IS NULL;
