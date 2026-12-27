-- The agents somebody said "not yet" to that haven't said since that they're done, by who said it and when: Home keeps
-- each for whoever sent it back, however long ago that was (githost#1142). A goal set since is another goal, and its row
-- still holds what was said of the one before. A goal is answered now and then, so a turn, a sleep or a status doesn't
-- touch it.
--
-- A query repeats the condition and the expression as written here, or SQLite doesn't use the index.
CREATE INDEX agent_listing_sent_back ON agent_listing (json_extract(goal_said, '$.call.by'), called_at)
  WHERE goal_state IN ('working', 'idle') AND json_extract(goal_said, '$.call.verdict') = 'not_yet' AND called_at >= goal_set_at
    AND revoked_at IS NULL;
