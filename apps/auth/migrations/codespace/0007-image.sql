-- Codespace, version 7: the image its devcontainer.json named at the commit its setup was read at, as one
-- githost has built (lib's agent-image.ts); null: none, and it starts githost's standard image.
ALTER TABLE Codespace ADD COLUMN image TEXT;
