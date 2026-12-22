-- When an agent's own credential was first used, kept after the token's row goes (githost#813): an agent that has
-- been at work on its own token, here or anywhere else, isn't started by a message as one that never was.
CREATE TABLE CredentialUsed (
  accountId INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);
INSERT INTO CredentialUsed (accountId, at)
  SELECT accountId, min(lastUsedAt) FROM Token
  WHERE lastUsedAt IS NOT NULL AND EXISTS (SELECT 1 FROM Account WHERE type = 'Bot')
  GROUP BY accountId;
