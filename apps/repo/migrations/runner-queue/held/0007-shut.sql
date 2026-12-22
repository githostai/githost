-- RunnerQueue aspect "held" v7: a start in a codespace that's shut to its person is held for that, "access-ended" or
-- "locked", and says so (githost#851). SQLite changes no CHECK in place, so both tables are made again.
CREATE TABLE held_state_next (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  reason TEXT CHECK (reason IN ('sandbox', 'runner', 'sign-in', 'offline', 'claude-missing', 'not-trusted', 'signing-in', 'full', 'limit', 'setup', 'access-ended', 'locked')),
  -- Whether a limit keeps the codespace asleep, as its owner's Tenant last answered. Null: not asked since it slept.
  limited INTEGER CHECK (limited IN (0, 1))
);
INSERT INTO held_state_next (k, reason, limited) SELECT k, reason, limited FROM held_state;
DROP TABLE held_state;
ALTER TABLE held_state_next RENAME TO held_state;
CREATE TABLE held_next (
  job TEXT PRIMARY KEY,
  agent_id INTEGER NOT NULL,
  -- Since when this start has been held: the ask's `at`, kept as the reason changes.
  at INTEGER NOT NULL,
  -- What holds it now. Null: nothing does any more, and the row goes once that's told.
  reason TEXT CHECK (reason IN ('sandbox', 'runner', 'sign-in', 'offline', 'stopped', 'claude-missing', 'not-trusted', 'signing-in', 'full', 'limit', 'setup', 'access-ended', 'locked')),
  -- What its agent's Account was last told. Null: nothing yet.
  told TEXT CHECK (told IN ('sandbox', 'runner', 'sign-in', 'offline', 'stopped', 'claude-missing', 'not-trusted', 'signing-in', 'full', 'limit', 'setup', 'access-ended', 'locked'))
);
INSERT INTO held_next (job, agent_id, at, reason, told) SELECT job, agent_id, at, reason, told FROM held;
DROP TABLE held;
ALTER TABLE held_next RENAME TO held;
-- The rows still to tell, which the send reads a page of.
CREATE INDEX held_untold ON held (job) WHERE reason IS NOT told;
