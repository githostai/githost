-- What reservations hold, kept as a total, so a check reads a row however many pushes and uploads are in
-- flight. A reservation holds from when it's made until it's settled or expires; its row is kept after
-- that, so a late settle still finds it, and `held` says whether it still counts in the total. Written
-- with `reservations` by the usage aspect alone (usage-sql.ts).
ALTER TABLE reservations ADD COLUMN held INTEGER NOT NULL DEFAULT 1 CHECK (held IN (0, 1));
UPDATE reservations SET held = 0 WHERE expires_at <= CAST(unixepoch('subsec') * 1000 AS INTEGER);
CREATE INDEX reservations_held ON reservations (held, expires_at);

CREATE TABLE reserved_totals (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  bytes INTEGER NOT NULL,
  repos INTEGER NOT NULL
);
INSERT INTO reserved_totals (k, bytes, repos)
SELECT 1, COALESCE(SUM(bytes), 0), COALESCE(SUM(repo), 0) FROM reservations WHERE held = 1;
