-- When a whole transcript put together was first given to somebody. A live session's is given for a
-- moment more: whoever asks after that gets what came since. NULL until then.
ALTER TABLE TranscriptWhole ADD COLUMN givenAt INTEGER;
