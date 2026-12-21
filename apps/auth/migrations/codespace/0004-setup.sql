-- Codespace, version 4: how its setup stands, as its machine last said (lib's machine-setup.ts), as JSON;
-- null: it hasn't said.
ALTER TABLE Codespace ADD COLUMN setup TEXT CHECK (setup IS NULL OR json_valid(setup));
