-- The other owners whose tokens an ending agent's own came from, as JSON: asked, as the list is
-- read, whether that token was revoked since (githost#618). An agent told of before this has none until
-- its next warning.
ALTER TABLE EndingAgent ADD COLUMN givers TEXT NOT NULL DEFAULT '[]';
