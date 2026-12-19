-- What a slot's line says: its facets as they stood when it last settled. A delivery says this much
-- and its acknowledgment has heard this much, not what came since and is still settling. NULL on a
-- slot that hasn't settled since this was added (slots-sql.ts SAID).
ALTER TABLE slots ADD COLUMN said_facets TEXT;
