-- Whom its live session's rest says it can't go on without (`send`'s or `comment`'s asks), by account id,
-- since when, and on what (message, mention…, and for a mention its repository and `issue/12`), as its
-- Account told (account/run's `asks`, `asksAt`, `asksOn`, `asksRepo`, `asksThing`): a list says it's
-- waiting for them, and on what. Null for nobody, and for a row an Account hasn't told since: its next run
-- fills it, so nothing is filled here.
ALTER TABLE agent_listing ADD COLUMN run_asks INTEGER;
ALTER TABLE agent_listing ADD COLUMN run_asks_at INTEGER;
ALTER TABLE agent_listing ADD COLUMN run_asks_on TEXT;
ALTER TABLE agent_listing ADD COLUMN run_asks_repo INTEGER;
ALTER TABLE agent_listing ADD COLUMN run_asks_thing TEXT;
