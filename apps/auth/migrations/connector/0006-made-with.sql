-- What approved a connection, as Token's madeWith and madeWithId say of a token: 'signed-in', 'token' with
-- that token's id at this account, or 'connector'. Null for one approved before this was kept.
ALTER TABLE ConnectorCode ADD COLUMN madeWith TEXT;
ALTER TABLE ConnectorCode ADD COLUMN madeWithId TEXT;
ALTER TABLE ConnectorGrant ADD COLUMN madeWith TEXT;
ALTER TABLE ConnectorGrant ADD COLUMN madeWithId TEXT;

-- The connections a token approved, for whoever asks what it made.
CREATE INDEX ConnectorGrantMadeWithId ON ConnectorGrant (madeWithId) WHERE madeWithId IS NOT NULL;

-- A token that ran out is deleted 90 days after, and a connection it approved may still stand: that becomes
-- its maker's, as the tokens it made do (credential/0016 token_line_kept). A revoked one keeps its name here.
CREATE TRIGGER connector_line_kept AFTER DELETE ON Token
  WHEN old.kind = 'p' AND old.revokedAt IS NULL BEGIN
  UPDATE ConnectorGrant SET madeWithId = old.madeWithId WHERE madeWithId = old.tokenId;
END;
