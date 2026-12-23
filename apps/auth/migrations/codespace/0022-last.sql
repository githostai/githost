-- Codespace, version 22: before one that nobody has used is deleted for its age, what only its disk has goes to downloads
-- for its person (githost#925).

-- When that begins, ms: three days before it's deleted, or as it's due where it's kept three days or less. Null: it's up,
-- it began, or it never was up, so there's nothing on a disk.
ALTER TABLE Codespace ADD COLUMN lastAt INTEGER;
UPDATE Codespace SET lastAt = CASE WHEN expiresAt - upAt > 3 * 86400000 THEN expiresAt - 3 * 86400000 ELSE expiresAt END
  WHERE accessEndedAt IS NULL AND upAt > createdAt;
CREATE INDEX CodespaceLastAt ON Codespace (lastAt) WHERE lastAt IS NOT NULL;
CREATE TRIGGER CodespaceLastDue AFTER UPDATE OF expiresAt ON Codespace
WHEN old.expiresAt IS NOT new.expiresAt BEGIN
  UPDATE Codespace SET lastAt = CASE WHEN new.accessEndedAt IS NOT NULL OR new.upAt <= new.createdAt THEN NULL
    WHEN new.expiresAt - new.upAt > 3 * 86400000 THEN new.expiresAt - 3 * 86400000 ELSE new.expiresAt END WHERE id = new.id;
END;

-- One being saved so, or saved: it goes as soon as somebody uses the codespace, and with it.
CREATE TABLE CodespaceLast (
  codespaceId TEXT PRIMARY KEY NOT NULL,
  -- The job its githostd answers.
  id TEXT NOT NULL UNIQUE,
  -- When the codespace was due to be deleted as this began: it waits for the save this much longer at most (LAST_MOST_MS).
  dueAt INTEGER NOT NULL,
  -- While its machine is up for this alone: until when an answer may come. Then nobody is in it and it's given nothing.
  askedUntil INTEGER,
  -- Answered, or given up on: until when what's heard of its machine is of that one, which is on its way down.
  closingUntil INTEGER,
  -- When it was all sent; null until then.
  doneAt INTEGER,
  -- Why the last try wasn't, for the logs, and when that was: it's asked again after a while, longer each time (codespace.ts lastAgainMs).
  failed TEXT,
  failedAt INTEGER,
  tries INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TRIGGER CodespaceLastDelete AFTER DELETE ON Codespace BEGIN
  DELETE FROM CodespaceLast WHERE codespaceId = old.id;
END;

-- What was sent, each a ZIP in the codespace's saved folder at the engine. They outlast the codespace.
CREATE TABLE CodespaceDownload (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The codespace's runner, whose saved folder it's in, and what its person called the codespace.
  runner TEXT NOT NULL,
  codespace TEXT NOT NULL,
  name TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  files INTEGER NOT NULL,
  commits INTEGER NOT NULL,
  missing INTEGER NOT NULL,
  -- 1: a clone whose commits couldn't be read, so it has its files alone.
  filesOnly INTEGER NOT NULL,
  -- The clone's folder; null for the files in no repository.
  path TEXT,
  -- The agent whose folder it was in; null for its person's own.
  agent TEXT,
  -- The clone's repository on githost as its address has it; null where it had none here. Its id then, null where none was
  -- found by that name, and whose it was, null where nobody was found either: then nobody may have it.
  repository TEXT,
  repoId INTEGER,
  repoOwnerId INTEGER,
  madeAt INTEGER NOT NULL,
  -- When it goes; null until its person was told of it.
  goesAt INTEGER,
  UNIQUE (runner, name)
) STRICT;
CREATE INDEX CodespaceDownloadGoes ON CodespaceDownload (goesAt) WHERE goesAt IS NOT NULL;
