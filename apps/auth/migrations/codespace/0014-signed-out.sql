-- Codespace, version 14: what locked it, the revoke of the token that made it or its person signing out everywhere;
-- and whether its agents could work there until then and it was up, for a start that puts both back. Null: it isn't
-- locked.
ALTER TABLE Codespace ADD COLUMN lockedBy TEXT CHECK (lockedBy IN ('token', 'signed-out'));
ALTER TABLE Codespace ADD COLUMN lockedStood INTEGER CHECK (lockedStood IN (0, 1));
ALTER TABLE Codespace ADD COLUMN lockedUp INTEGER CHECK (lockedUp IN (0, 1));
UPDATE Codespace SET lockedBy = 'token', lockedStood = 0, lockedUp = 1 WHERE lockedAt IS NOT NULL;
-- When its person last signed out everywhere: a seal from before then neither makes a codespace nor unlocks one.
CREATE TABLE CodespaceSignedOut (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  at INTEGER NOT NULL
) STRICT;
