-- A reservation's id is random, so holding one writes its row and its index and no counter's.
CREATE TABLE reservations_next (
  reservation_id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  repo INTEGER NOT NULL CHECK (repo IN (0, 1)),
  use_kind TEXT NOT NULL CHECK (use_kind IN ('push', 'release-asset', 'artifact', 'cache-entry')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
INSERT INTO reservations_next (reservation_id, repo_id, bytes, repo, use_kind, created_at, expires_at)
  SELECT reservation_id, repo_id, bytes, repo, use_kind, created_at, expires_at FROM reservations;
DROP TABLE reservations;
ALTER TABLE reservations_next RENAME TO reservations;
CREATE INDEX reservations_expires ON reservations (expires_at);
