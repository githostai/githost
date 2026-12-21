-- Codespace, version 5: what `git` and `gh` use in a codespace's terminal, as its person (docs/contributing/
-- runners.md): a credential for its one repository, an hour each, asked for by githostd as it's needed.
-- The text is never kept: hash is its SHA-256, hex. Each is looked up with its codespace's own row at every
-- use, so it's nothing once the codespace is deleted or its access to the repository has ended.
CREATE TABLE CodespaceToken (
  hash TEXT PRIMARY KEY NOT NULL,
  codespaceId TEXT NOT NULL,
  expiresAt INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX CodespaceTokenOf ON CodespaceToken (codespaceId, expiresAt);
CREATE TRIGGER CodespaceTokenDelete AFTER DELETE ON Codespace BEGIN
  DELETE FROM CodespaceToken WHERE codespaceId = old.id;
END;
