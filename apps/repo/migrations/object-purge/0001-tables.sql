-- The object-purge aspect (githost/githost#495): how far a purged repository's R2 objects outside
-- its packs (its images, release assets and CI's objects) are deleted. One row, from the purge's
-- first step; it goes with the object when the purge wipes it.
CREATE TABLE object_purge (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- How many of the prefixes (object-purge-ops.ts, PREFIXES) are empty, in order.
  done INTEGER NOT NULL
);
