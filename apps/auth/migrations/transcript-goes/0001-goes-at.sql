-- When a transcript is let go. Null: never, which is how one is kept unless its program sets a number of
-- days (`transcripts_days`), counted from when its session ends, or somebody deletes it for good, when
-- what it holds goes at once. The retention pass reads only those that have a time.
ALTER TABLE Transcript ADD COLUMN goesAt INTEGER;

UPDATE Transcript SET goesAt = CASE
  WHEN deletedAt IS NOT NULL THEN CASE WHEN parts > 0 THEN deletedAt END
  -- Its session is gone, so nobody can be told apart as who may read it.
  WHEN NOT EXISTS (SELECT 1 FROM Session s
    WHERE s.accountId = Transcript.accountId AND s.id = Transcript.session) THEN 0
  WHEN keepDays > 0 THEN (SELECT s.endedAt + Transcript.keepDays * 86400000 FROM Session s
    WHERE s.accountId = Transcript.accountId AND s.id = Transcript.session)
END;

CREATE INDEX TranscriptGoes ON Transcript (accountId, goesAt) WHERE goesAt IS NOT NULL;
