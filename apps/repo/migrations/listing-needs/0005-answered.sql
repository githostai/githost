-- When whoever set its goal, or the person at the head of its chain, last wrote to it with the goal idle (githost#834):
-- a turn that ends after that with the goal still idle says again that it stopped. Null where nobody has since this
-- column was made, so the next turn that ends says so.
ALTER TABLE agent_listing ADD COLUMN goal_answered_at INTEGER
