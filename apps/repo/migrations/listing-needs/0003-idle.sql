-- Since when its goal has been idle with nobody having written to the agent (githost#834): null once whoever set the
-- goal, or the person at the head of its chain, writes to it, and while the goal is in any other state. An agent idle
-- already counts from when its row last changed.
ALTER TABLE agent_listing ADD COLUMN goal_idle_since INTEGER;
UPDATE agent_listing SET goal_idle_since = changed_at WHERE goal_state = 'idle';
