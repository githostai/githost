-- An agent's machine may be `Queued`: asked for, and waiting for a place among its owner's agents running
-- at once. SQLite can't change a column's check, so the column is made again, with what it held.
ALTER TABLE SessionState ADD COLUMN machineNow TEXT
  CHECK (machineNow IN ('Queued', 'Starting', 'Available', 'ShuttingDown', 'Shutdown', 'Failed'));
UPDATE SessionState SET machineNow = machineState WHERE machineState IS NOT NULL;
ALTER TABLE SessionState DROP COLUMN machineState;
ALTER TABLE SessionState RENAME COLUMN machineNow TO machineState;
