-- The agents at work on a goal another agent set, by who set it (agents' ids start at 2^30): whom that agent
-- waits for at its turn's end (githost#834). A goal is set, claimed or answered now and then, so an ordinary
-- turn, sleep or status doesn't touch it.
--
-- A query repeats the condition as written here, or SQLite doesn't use the index.
CREATE INDEX agent_listing_goal_working ON agent_listing (goal_set_by, account_id)
  WHERE goal_set_by >= 1073741824 AND goal_state = 'working' AND revoked_at IS NULL;
