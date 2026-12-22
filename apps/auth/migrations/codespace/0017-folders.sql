-- Codespace, version 17: the folders agents have there, those that ended included, as its machine last said (lib's
-- agent-folders.ts), as JSON; null: it never has. For its person only: it names files, and work of other repositories.
ALTER TABLE Codespace ADD COLUMN folders TEXT CHECK (folders IS NULL OR json_valid(folders));
