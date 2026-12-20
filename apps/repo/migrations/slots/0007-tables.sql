-- The slots aspect: settle and supersede. One slot
-- per subject, keyed like its thread. seen_facets and now_facets hold facet → [value, version,
-- tag]; by is the ids of who changed it since it was last read (≤ 5). due is when it fires; fired
-- the ring and token it last rang at, delivered the token an agent acked; lease the delivery that
-- holds it (`<deliveryId>\t<token>`) until lease_until.
CREATE TABLE slots (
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

CREATE INDEX slots_due ON slots (due) WHERE due IS NOT NULL;

CREATE INDEX slots_repo ON slots (repo_id);

CREATE INDEX slots_lease ON slots (lease) WHERE lease IS NOT NULL;

CREATE INDEX slots_idle ON slots (updated_at) WHERE due IS NULL;

CREATE INDEX slots_held ON slots (repo_id) WHERE held = 1;

CREATE INDEX slots_unacked ON slots (at, key) WHERE fired IS NOT NULL AND (delivered IS NULL OR delivered != fired);
