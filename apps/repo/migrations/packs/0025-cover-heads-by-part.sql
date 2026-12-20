-- The packs aspect, version 25: a cover's heads are a row for every 20,000, where they were a row
-- each. They're written once, read only all together and deleted with the cover, so a repository's
-- branches and tags no longer set what asking for a cover, or a clone checked against one, costs.
--   oids: a JSON array, in order, and the parts in order of `part` (cover-sql.ts HEADS_PER_PART).
-- The covers there are keep theirs.
CREATE TABLE pack_cover_heads_aside AS SELECT cover_id, oid FROM pack_cover_heads;
DROP TABLE pack_cover_heads;
CREATE TABLE pack_cover_heads (
  cover_id INTEGER NOT NULL,
  part INTEGER NOT NULL,
  oids TEXT NOT NULL,
  PRIMARY KEY (cover_id, part)
) WITHOUT ROWID;
INSERT INTO pack_cover_heads (cover_id, part, oids)
  SELECT cover_id, part, json_group_array(oid) FROM (
    SELECT cover_id, oid, (ROW_NUMBER() OVER (PARTITION BY cover_id ORDER BY oid) - 1) / 20000 AS part
    FROM pack_cover_heads_aside ORDER BY cover_id, oid
  ) GROUP BY cover_id, part;
DROP TABLE pack_cover_heads_aside;
