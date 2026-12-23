-- How many of the owner's agents that aren't retired are revoked: they can't work, so they take up no place at its
-- limit (githost#967). Each owner counts its own here, once; markListed and deleteOwned keep it from now on.
ALTER TABLE AgentIds ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked >= 0);

UPDATE AgentIds SET revoked =
  (SELECT count(*) FROM OwnedAgent WHERE retiredAt IS NULL AND made = 1 AND revokedAt IS NOT NULL) WHERE id = 1;
