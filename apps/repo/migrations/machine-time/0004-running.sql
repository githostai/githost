-- What the machines running now add up to, one row a size, so the month's use reads a few rows however
-- many run: how many run, and the sum of the time each is charged up to, taken no earlier than `since`,
-- the start of the month the row was last written in. Written with `machines`, in the same statement
-- group, by the machine-time aspect alone (machine-time-sql.ts).
CREATE TABLE machine_running (
  size TEXT PRIMARY KEY,
  machines INTEGER NOT NULL CHECK (machines >= 0),
  charged_sum INTEGER NOT NULL,
  since INTEGER NOT NULL
) WITHOUT ROWID;

-- A machine counted while its runner held a place, and no longer: once a place goes, its machine goes
-- with it now (places-ops.ts), so one whose place ran out before then goes here.
DELETE FROM machines WHERE runner_id NOT IN (
  SELECT holder FROM places WHERE kind = 'session' AND until > CAST(unixepoch('subsec') * 1000 AS INTEGER)
);

INSERT INTO machine_running (size, machines, charged_sum, since)
SELECT size, COUNT(*), SUM(MAX(charged_to, m.start)), m.start
FROM machines, (SELECT CAST(unixepoch('now', 'start of month') * 1000 AS INTEGER) AS start) AS m
GROUP BY size;
