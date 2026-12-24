-- When what an agent spent itself was last heard of (githost#388), so a page can say who is spending now: quarters
-- only say which quarter hour. Null until it spends again.
ALTER TABLE agent_spent ADD COLUMN last_at INTEGER;
CREATE INDEX agent_spent_last ON agent_spent (last_at) WHERE last_at IS NOT NULL;
