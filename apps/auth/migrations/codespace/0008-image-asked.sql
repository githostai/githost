-- Codespace, version 8: what its devcontainer.json asked to run in, at the commit its setup was read at (lib's
-- devcontainer.ts ImageAsked, JSON), whether or not githost has it; null: nothing, or made before this was kept.
ALTER TABLE Codespace ADD COLUMN imageAsked TEXT;
