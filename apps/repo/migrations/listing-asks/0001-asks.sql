-- Whom its live session's rest says it can't go on without (`send`'s asks), by account id, and since when,
-- as its Account told (account/run's `asks`, `asksAt`): a list says it's waiting for them. Null for nobody,
-- and for a row an Account hasn't told since: its next run fills it, so nothing is filled here.
ALTER TABLE agent_listing ADD COLUMN run_asks INTEGER;
ALTER TABLE agent_listing ADD COLUMN run_asks_at INTEGER;
