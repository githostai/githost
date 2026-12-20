-- The usage aspect, version 6: a reservation may be for an image (githost/githost#482). SQLite
-- can't change a CHECK in place, so the table is made again with the wider one and its rows copied.
CREATE TABLE reservations_new (
  reservation_id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  repo INTEGER NOT NULL CHECK (repo IN (0, 1)),
  use_kind TEXT NOT NULL CHECK (use_kind IN ('push', 'release-asset', 'artifact', 'cache-entry', 'image')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

INSERT INTO reservations_new (reservation_id, repo_id, bytes, repo, use_kind, created_at, expires_at)
  SELECT reservation_id, repo_id, bytes, repo, use_kind, created_at, expires_at FROM reservations;

DROP TABLE reservations;

ALTER TABLE reservations_new RENAME TO reservations;

CREATE INDEX reservations_expires ON reservations (expires_at);
