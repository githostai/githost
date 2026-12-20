-- A container's machine may be `Queued`: asked for, and waiting for a place among its owner's agents
-- running at once. SQLite can't change a column's check, so the column is made again, with what it held.
ALTER TABLE runner ADD COLUMN machine_now TEXT
  CHECK (machine_now IN ('Queued', 'Starting', 'Available', 'ShuttingDown', 'Shutdown', 'Failed'));
UPDATE runner SET machine_now = machine_state WHERE machine_state IS NOT NULL;
ALTER TABLE runner DROP COLUMN machine_state;
ALTER TABLE runner RENAME COLUMN machine_now TO machine_state;
