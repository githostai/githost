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

-- When its person's access to its repository ends, what wasn't pushed there is kept: its githostd is woken
-- once to push it to `ref` (`refs/heads/ended/<login>/<codespace>/<time>`), with a credential that does
-- that alone (program#474, 1302-1307). One a codespace, made as access ends, and asked again until it's
-- done or its codespace is deleted, KEPT_MS after access ended (codespace-sql.ts setExpiry); it goes with it.
CREATE TABLE CodespaceKeep (
  id TEXT PRIMARY KEY NOT NULL,
  codespaceId TEXT NOT NULL UNIQUE,
  ref TEXT NOT NULL,
  -- Its credential: the SHA-256 of its text, hex, and when it ends; null before one is given and once it's
  -- answered. A new one replaces the last, so one at most is good.
  hash TEXT UNIQUE,
  tokenEndsAt INTEGER,
  -- When every clone said it was kept, or had nothing to keep; null until then.
  keptAt INTEGER,
  -- What its githostd last answered, each clone's, as JSON; null before an answer.
  clones TEXT,
  -- Why it last couldn't be kept, in its githostd's words, and when it first couldn't; null before then.
  failed TEXT,
  failedAt INTEGER
) STRICT;
CREATE TRIGGER CodespaceKeepDelete AFTER DELETE ON Codespace BEGIN
  DELETE FROM CodespaceKeep WHERE codespaceId = old.id;
END;
-- Where its unpushed work was kept, the first clone's ref; null when nothing was, or before.
ALTER TABLE Codespace ADD COLUMN savedAs TEXT;
