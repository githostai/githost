-- What this fork last heard of the repository it was forked from being deleted, restored or purged, and
-- what became of it by that. A telling older than seq is late, and changes nothing here.
CREATE TABLE fork_parent_told (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  -- The parent's own event that did it.
  seq INTEGER NOT NULL,
  -- The parent as it was then.
  stands TEXT NOT NULL CHECK (stands IN ('deleted', 'restored', 'purged')),
  -- 'stays': public as its parent was deleted, or it never heard that its parent was, so it stays. 'with': deleted with its parent, and comes back
  -- with it. 'own': deleted by its own people, so it doesn't come back with its parent.
  fate TEXT NOT NULL CHECK (fate IN ('stays', 'with', 'own')),
  -- Who had work open here as it was deleted with its parent, and could read it: account ids, JSON. They
  -- hear what becomes of it, as its administrators do.
  people TEXT NOT NULL DEFAULT '[]'
);

-- Whether each fork goes for good if this deleted repository does, as the fork answered.
ALTER TABLE forks ADD COLUMN goes INTEGER NOT NULL DEFAULT 0;
