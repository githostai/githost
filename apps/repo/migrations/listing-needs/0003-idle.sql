-- Since when its goal has been idle with nobody having written to the agent (githost#834): null once whoever set the
-- goal, or the person at the head of its chain, writes to it, and while the goal is in any other state. An agent idle
-- already counts from when its row last changed, if that's within a week: work that stopped before then is history, and
-- its goal's setter was sent a message at the time.
ALTER TABLE agent_listing ADD COLUMN goal_idle_since INTEGER;
UPDATE agent_listing SET goal_idle_since = changed_at WHERE goal_state = 'idle'
  AND changed_at > (unixepoch() - 7 * 86400) * 1000;
