-- The machine-time aspect's tables (one object is one Tenant, the payer). Only that aspect writes them.
-- Money is whole micro-dollars.

-- The most this payer's machines may cost in a month, set by whoever runs the githost. No row: no limit.
CREATE TABLE machine_limit (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  micros INTEGER NOT NULL CHECK (micros >= 0)
);

-- What its machines cost by month ("2026-12", UTC), at the rates when each stretch was charged.
CREATE TABLE machine_months (
  period TEXT PRIMARY KEY,
  micros INTEGER NOT NULL
) WITHOUT ROWID;

-- The same by agent, to say which use the most.
CREATE TABLE machine_spend (
  period TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  micros INTEGER NOT NULL,
  PRIMARY KEY (period, agent_id)
) WITHOUT ROWID;

-- The machines that may be running, one row each: its size, and the time it's charged up to. It counts
-- only while its runner holds a place, so one whose end nobody heard stops counting with its place.
CREATE TABLE machines (
  runner_id TEXT PRIMARY KEY,
  agent_id INTEGER NOT NULL,
  size TEXT NOT NULL,
  charged_to INTEGER NOT NULL
) WITHOUT ROWID;
