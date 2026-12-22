-- Its organization's deletion revoked it, which a restore undoes: its home is told it's stopped, never that it has
-- ended, so what it made and the keys it was given there are its own again (githost#362). 0: anything else did.
ALTER TABLE TreeState ADD COLUMN revokedWithOrg INTEGER NOT NULL DEFAULT 0;
