-- The other keys that go with a gone one, as a JSON array: a merge folds up to 16 parts at once, and their
-- keys go together, so they take one row and not one each. NULL when the key goes alone.
ALTER TABLE TranscriptGone ADD COLUMN also TEXT;
