-- A Claude limit some of this account's agents sleep on, that another on the same sign-in got an answer under: the
-- limit may have lifted before its reset. One row for each sign-in and reset, gone once that has passed.
CREATE TABLE limit_lifted (
  -- Whose sign-in, as agent_listing's incident_about has it, and the reset they wait for, ms.
  about TEXT NOT NULL,
  until INTEGER NOT NULL,
  -- When Claude last answered on that sign-in.
  answered_at INTEGER NOT NULL,
  -- The agent asked last to find out, and when; both null for none that counts.
  tried_id INTEGER,
  tried_at INTEGER,
  -- When all of them were last told that it has.
  told_at INTEGER,
  PRIMARY KEY (about, until)
) STRICT, WITHOUT ROWID;
