-- A slot is its key: one row, not a second key besides. Every slot and column kept.
CREATE TABLE slots_7 (
  key TEXT PRIMARY KEY,
  repo_id INTEGER,
  repo TEXT,
  subject TEXT NOT NULL,
  reason TEXT NOT NULL,
  seen_facets TEXT NOT NULL,
  now_facets TEXT NOT NULL,
  said_facets TEXT,
  leased_facets TEXT,
  actor TEXT,
  by TEXT NOT NULL DEFAULT '[]',
  watch TEXT,
  retired_mention_id INTEGER,
  admin INTEGER NOT NULL DEFAULT 0,
  reach TEXT,
  asked TEXT,
  first_at INTEGER,
  due INTEGER,
  held INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  rings INTEGER NOT NULL DEFAULT 0,
  fired TEXT,
  delivered TEXT,
  change TEXT,
  lease TEXT,
  lease_until INTEGER,
  at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO slots_7 (key, repo_id, repo, subject, reason, seen_facets, now_facets, said_facets, leased_facets, actor, by,
  watch, retired_mention_id, admin, reach, asked, first_at, due, held, attempts, rings, fired, delivered, change, lease,
  lease_until, at, updated_at)
SELECT key, repo_id, repo, subject, reason, seen_facets, now_facets, said_facets, leased_facets, actor, by,
  watch, retired_mention_id, admin, reach, asked, first_at, due, held, attempts, rings, fired, delivered, change, lease,
  lease_until, at, updated_at FROM slots;
DROP TABLE slots;
ALTER TABLE slots_7 RENAME TO slots;
CREATE INDEX slots_due ON slots (due) WHERE due IS NOT NULL;
CREATE INDEX slots_repo ON slots (repo_id);
CREATE INDEX slots_lease ON slots (lease) WHERE lease IS NOT NULL;
CREATE INDEX slots_idle ON slots (updated_at) WHERE due IS NULL;
CREATE INDEX slots_held ON slots (repo_id) WHERE held = 1;
CREATE INDEX slots_unacked ON slots (at, key) WHERE fired IS NOT NULL AND (delivered IS NULL OR delivered != fired);
-- slots/settle's mark goes: the slots say when each is due, and the queue keeps one message for them.
DROP TABLE slots_state;
