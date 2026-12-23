-- Codespace, version 21: that its disk can't be saved, as JSON (lib's machine-unsaved.ts), while that lasts; null: it can, or
-- it's down. `unsavedAt` is when the engine said so, ms: an older word changes nothing.
ALTER TABLE Codespace ADD COLUMN unsaved TEXT CHECK (unsaved IS NULL OR json_valid(unsaved));
ALTER TABLE Codespace ADD COLUMN unsavedAt INTEGER NOT NULL DEFAULT 0;
