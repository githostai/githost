-- Each part of an entry's archive, in order, as its runner sent it: JSON [{size, sha256}], which a restore
-- checks what it fetches against (githost/githost#423). Null for an entry saved without them.
ALTER TABLE ci_caches ADD COLUMN parts TEXT;
