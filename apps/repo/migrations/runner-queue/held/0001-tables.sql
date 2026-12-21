-- RunnerQueue aspect "held" v1 (src/runner-queue/held/): the starts this runner holds on its person
-- (program#474), each told to its agent's Account as an ask of them, and told again when it changes.
-- What holds the runner's starts now: one row, written when it changes. Null: nothing holds them.
CREATE TABLE held_state (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  reason TEXT CHECK (reason IN ('sandbox', 'runner', 'sign-in', 'offline'))
);
INSERT INTO held_state (k, reason) VALUES (1, NULL);
-- One row a queued start held on the person, for as long as its agent's Account has to hear of it.
CREATE TABLE held (
  job TEXT PRIMARY KEY,
  agent_id INTEGER NOT NULL,
  -- Since when this start has been held: the ask's `at`, kept as the reason changes.
  at INTEGER NOT NULL,
  -- What holds it now. Null: nothing does any more, and the row goes once that's told.
  reason TEXT CHECK (reason IN ('sandbox', 'runner', 'sign-in', 'offline')),
  -- What its agent's Account was last told. Null: nothing yet.
  told TEXT CHECK (told IN ('sandbox', 'runner', 'sign-in', 'offline'))
);
-- The rows still to tell, which the send reads a page of.
CREATE INDEX held_untold ON held (job) WHERE reason IS NOT told;
