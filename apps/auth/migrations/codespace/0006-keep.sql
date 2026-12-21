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
  failedAt INTEGER,
  -- When the repository's owners were told it couldn't be kept: only once a clone of their own repository
  -- couldn't be, never for another's. Null: they weren't, so they hear nothing more of it.
  ownersTold INTEGER
) STRICT;
CREATE TRIGGER CodespaceKeepDelete AFTER DELETE ON Codespace BEGIN
  DELETE FROM CodespaceKeep WHERE codespaceId = old.id;
END;
-- Where its unpushed work was kept, the first clone's ref; null when nothing was, or before.
ALTER TABLE Codespace ADD COLUMN savedAs TEXT;
