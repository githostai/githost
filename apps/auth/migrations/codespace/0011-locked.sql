-- Codespace, version 11: since when it's locked, and the name its person gave the token that made it: revoking that
-- token stops what it made, and each stays stopped until its person starts it (codespace-act-ops.ts lock). Null: it
-- isn't.
ALTER TABLE Codespace ADD COLUMN lockedAt INTEGER;
ALTER TABLE Codespace ADD COLUMN lockedWith TEXT CHECK ((lockedWith IS NULL) = (lockedAt IS NULL));
