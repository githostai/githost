-- Codespace, version 15: what saves a retired agent's work from a codespace (codespace-save-ops.ts): a credential
-- that creates `ref`, or one beginning with it and `-`, wherever this person may push, and does nothing else. The
-- newest for each agent (its login); hash is the SHA-256 of its text, hex. It goes with its codespace.
CREATE TABLE CodespaceSave (
  hash TEXT PRIMARY KEY NOT NULL,
  codespaceId TEXT NOT NULL,
  agent TEXT NOT NULL,
  ref TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  UNIQUE (codespaceId, agent)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER CodespaceSaveDelete AFTER DELETE ON Codespace BEGIN
  DELETE FROM CodespaceSave WHERE codespaceId = old.id;
END;
