-- The inbox aspect: the entity, one row. An Inbox is one principal's, `i<accountId>`, made by
-- Account's create (POST /) and gone with Account's deletion (DELETE /, deleteAll).
CREATE TABLE inbox (
  account_id INTEGER PRIMARY KEY,
  created_at INTEGER NOT NULL,
  -- When the agent was retired, as auth said (PUT /retired): from then on what's addressed to it goes
  -- to whoever stands in for it, and nothing else is kept.
  retired_at INTEGER
);
