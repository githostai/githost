-- Codespace, version 10: the times it stopped with nobody asking that its person hasn't put away yet, newest last,
-- as JSON (lib's machine-crash.ts): when, and when the files it came back with are from.
ALTER TABLE Codespace ADD COLUMN crashes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(crashes));
