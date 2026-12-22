-- What a codespace was made with, as Token's madeWith and madeWithId say of a token: 'signed-in', 'token' with
-- that token's id at this account, or 'connector'. Null for one made before this was kept.
ALTER TABLE Codespace ADD COLUMN madeWith TEXT;
ALTER TABLE Codespace ADD COLUMN madeWithId TEXT;

-- The codespaces a token made, for whoever asks what it made.
CREATE INDEX CodespaceMadeWithId ON Codespace (madeWithId) WHERE madeWithId IS NOT NULL;

-- A token that ran out is deleted 90 days after, and a codespace it made may still be there: that becomes its
-- maker's, as the tokens it made do (credential/0016 token_line_kept). A revoked one keeps its name here.
CREATE TRIGGER codespace_line_kept AFTER DELETE ON Token
  WHEN old.kind = 'p' AND old.revokedAt IS NULL BEGIN
  UPDATE Codespace SET madeWithId = old.madeWithId WHERE madeWithId = old.tokenId;
END;
