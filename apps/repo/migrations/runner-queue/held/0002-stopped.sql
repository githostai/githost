-- RunnerQueue aspect "held" v2: a start its codespace's person stopped is held for that ("stopped"), and
-- its agent's Account is told so as for the other reasons. SQLite changes no CHECK in place, so the table is made again.
CREATE TABLE held_next (
  job TEXT PRIMARY KEY,
  agent_id INTEGER NOT NULL,
  -- Since when this start has been held: the ask's `at`, kept as the reason changes.
  at INTEGER NOT NULL,
  -- What holds it now. Null: nothing does any more, and the row goes once that's told.
  reason TEXT CHECK (reason IN ('sandbox', 'runner', 'sign-in', 'offline', 'stopped')),
  -- What its agent's Account was last told. Null: nothing yet.
  told TEXT CHECK (told IN ('sandbox', 'runner', 'sign-in', 'offline', 'stopped'))
);
INSERT INTO held_next (job, agent_id, at, reason, told) SELECT job, agent_id, at, reason, told FROM held;
DROP TABLE held;
ALTER TABLE held_next RENAME TO held;
-- The rows still to tell, which the send reads a page of.
CREATE INDEX held_untold ON held (job) WHERE reason IS NOT told;
