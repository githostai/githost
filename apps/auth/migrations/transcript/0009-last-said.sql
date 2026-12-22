-- When the newest line githost has of a transcript was written, as Claude Code stamps each (at most when it
-- came here): what the session took in after it isn't in githost's copy (githost/githost#742). Null: not
-- known yet, or nothing kept.
ALTER TABLE Transcript ADD COLUMN lastSaidAt INTEGER;
