-- The agents whose goals somebody last wrote to them about, by whom each answers to and when: those that rest on that
-- person's word, however many newer agents they lead (githost#1088). The time changes only when such a word is written or
-- the goal changes, never on a turn, a sleep or a status.
--
-- A query repeats the condition as written here, or SQLite doesn't use the index.
CREATE INDEX agent_listing_answered ON agent_listing (creator_id, goal_answered_at)
  WHERE goal_answered_at IS NOT NULL AND revoked_at IS NULL;
