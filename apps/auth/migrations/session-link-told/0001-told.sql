-- The `since` of the down Remote Control link its person was told of (session/link). Null while there's
-- none to tell of, and again once they're told it's over.
ALTER TABLE SessionState ADD COLUMN linkTold INTEGER;
