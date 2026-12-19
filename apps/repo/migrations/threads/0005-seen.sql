-- An event seen is its key: one row and its time's, not a second key besides.
CREATE TABLE seen_5 (
  event TEXT PRIMARY KEY,
  at INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO seen_5 (event, at) SELECT event, at FROM seen;
DROP TABLE seen;
ALTER TABLE seen_5 RENAME TO seen;
CREATE INDEX seen_at ON seen (at);
