-- How many places of a kind are held, and how many are wanted by those who wait, kept as each changes
-- (places-sql.ts writes them with `places` and `place_waits`), so an ask reads a row and not every place.
CREATE TABLE place_counts (
  kind TEXT PRIMARY KEY CHECK (kind IN ('job', 'session')),
  taken INTEGER NOT NULL CHECK (taken >= 0),
  wanted INTEGER NOT NULL CHECK (wanted >= 0)
) WITHOUT ROWID;

INSERT INTO place_counts (kind, taken, wanted)
SELECT k.kind,
  (SELECT COUNT(*) FROM places WHERE kind = k.kind),
  (SELECT COALESCE(SUM(wanted), 0) FROM place_waits WHERE kind = k.kind)
FROM (SELECT 'job' AS kind UNION ALL SELECT 'session') AS k;

-- Waits that went quiet, and those told of a place that didn't come for it, go a few at a time, oldest
-- first.
CREATE INDEX place_waits_asked ON place_waits (kind, asked_at);
CREATE INDEX place_waits_told ON place_waits (kind, told_at);
