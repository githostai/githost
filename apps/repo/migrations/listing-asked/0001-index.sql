-- The agents on a goal a person set that isn't done yet, by who set it and when: Home keeps each for whoever asked for it,
-- whichever agent leads it (githost#1130). A goal is set now and then, so a turn, a sleep or a status doesn't touch it.
-- The ids from 1073741824 are agents, whose goals for their own agents Home doesn't list.
--
-- A query repeats the condition as written here, or SQLite doesn't use the index.
CREATE INDEX agent_listing_asked ON agent_listing (goal_set_by, goal_set_at)
  WHERE goal_set_by < 1073741824 AND goal_state IN ('working', 'idle') AND revoked_at IS NULL;
