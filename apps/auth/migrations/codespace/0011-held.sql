-- Codespace, version 11: since when it's held, and the name its person gave the token that made it: revoking that
-- token stops what it made, and each stays stopped until its person starts it (codespace-act-ops.ts hold). Null: it
-- isn't.
ALTER TABLE Codespace ADD COLUMN heldAt INTEGER;
ALTER TABLE Codespace ADD COLUMN heldWith TEXT CHECK ((heldWith IS NULL) = (heldAt IS NULL));
