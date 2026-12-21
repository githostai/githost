-- The packs aspect, version 26: the SHA-256 (hex) of the reachable set in force, as the scan that
-- stored it computed it. The engine checks the set it reads against it. Null for a set stored
-- before scans reported it, which is read unchecked until the next scan replaces it.
ALTER TABLE pack_reach ADD COLUMN sha256 TEXT;
