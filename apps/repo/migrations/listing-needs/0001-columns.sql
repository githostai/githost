-- What the agent needs of somebody, if anything (githost#157): `stuck`, `asks`, `waits` or `unheard`, worked
-- out from the rest of its row (needs.ts needOf) by every write that could change it, and whom it asks.
-- What a person answers for is read by the head of the agent's chain, and what they were asked by who was
-- asked. Both hold only the agents that need somebody, so a team at work writes neither.
ALTER TABLE agent_listing ADD COLUMN needs TEXT;
ALTER TABLE agent_listing ADD COLUMN needs_who INTEGER;
CREATE INDEX agent_listing_needs ON agent_listing (head_id, account_id) WHERE needs IS NOT NULL;
CREATE INDEX agent_listing_needs_who ON agent_listing (needs_who, account_id) WHERE needs_who IS NOT NULL;
