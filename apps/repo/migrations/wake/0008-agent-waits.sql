-- Why a message to this Inbox's agent would wait now, as auth last told it (githost#200): a key of
-- the causes table, or null while what's sent is taken up; `at` orders auth's tellings, so a late
-- one changes nothing. One row; none until auth first tells a change.
CREATE TABLE agent_waits (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cause TEXT,
  at INTEGER NOT NULL
);
