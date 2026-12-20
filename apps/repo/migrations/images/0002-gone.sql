-- An image deleted within its uploader's day stays as a row until that day passes, out of every read,
-- so the per-uploader cap counts it: deleting doesn't free a slot. NULL: not deleted.
ALTER TABLE images ADD COLUMN gone_at INTEGER;
