-- The other owners whose tokens an ending agent's own came from, as JSON: asked, as the list is read,
-- whether that token was revoked since (githost#618). Null: not known yet, for an agent told of before
-- this, which reads as unchecked until its next warning writes the list. '[]': none.
ALTER TABLE EndingAgent ADD COLUMN givers TEXT;
