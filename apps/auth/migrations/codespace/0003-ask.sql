-- Codespace, version 3: what a codespace's queue is still to be asked, and when its person is told that
-- one asleep is about to be deleted.

-- What its queue is still to be asked (codespace-act-ops.ts hear). An act
-- writes it here and its message (codespace/ask) carries it, so none is lost or overtaken by an older one,
-- however long the queue takes to answer.
CREATE TABLE CodespaceAsk (
  id TEXT PRIMARY KEY NOT NULL,
  -- Its machine: 1 up, 0 down; null: neither.
  up INTEGER CHECK (up IN (0, 1)),
  -- Whether its person's agents may work there, as they pressed: 1 yes, 0 no; null: no press.
  standing INTEGER CHECK (standing IN (0, 1)),
  -- How many acts are in it, so one made while the queue is asked is kept.
  asks INTEGER NOT NULL CHECK (asks > 0)
) STRICT;
CREATE TRIGGER CodespaceAskDelete AFTER DELETE ON Codespace BEGIN
  DELETE FROM CodespaceAsk WHERE id = old.id;
END;

-- When its person last asked for it up, if they haven't stopped it since: one that goes down sooner after
-- that than its idle time didn't fall asleep of itself, so it's kept some days whatever they keep it for.
ALTER TABLE Codespace ADD COLUMN wantedAt INTEGER;
-- Whether it went down at its account's limit for the month, which its person didn't choose either.
ALTER TABLE Codespace ADD COLUMN limited INTEGER NOT NULL DEFAULT 0 CHECK (limited IN (0, 1));
-- When it was last known up, or made: its saved disk lasts so long from then, however often a start has
-- failed since.
ALTER TABLE Codespace ADD COLUMN upAt INTEGER NOT NULL DEFAULT 0;
UPDATE Codespace SET upAt = max(createdAt, lastUsedAt);

-- When its person is told that it's deleted soon: two days before, where it's kept four days or longer; null
-- once they were, while it's up, and where they keep it for less, which is a choice to hear nothing.
ALTER TABLE Codespace ADD COLUMN warnAt INTEGER;
-- Why Claude Code's sandbox couldn't start there, in its own words, as its machine last said; null: it
-- started, or nothing has said. Its agents are held while it can't, whatever its person does on the page.
ALTER TABLE Codespace ADD COLUMN sandboxRefused TEXT;
CREATE INDEX CodespaceWarn ON Codespace (warnAt) WHERE warnAt IS NOT NULL;
CREATE TRIGGER CodespaceExpiry AFTER UPDATE OF expiresAt ON Codespace
WHEN old.expiresAt IS NOT new.expiresAt BEGIN
  UPDATE Codespace SET warnAt = CASE WHEN new.expiresAt - new.upAt >= 4 * 86400000
    THEN new.expiresAt - 2 * 86400000 END WHERE id = new.id;
END;
