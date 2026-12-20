-- A transcript's last few bytes as stored move onto its own row, so an append writes the part and
-- the transcript, and no third row (#373). The next append is scanned with them, so a credential
-- split across two appends is still found (transcript-leaks.ts). `tailAt` is the offset they end
-- at: an append that starts anywhere else scans alone. Both are null until a scanned append.
ALTER TABLE Transcript ADD COLUMN tail BLOB;
ALTER TABLE Transcript ADD COLUMN tailAt INTEGER;

UPDATE Transcript SET
  tail = (SELECT t.tail FROM TranscriptTail t
    WHERE t.accountId = Transcript.accountId AND t.session = Transcript.session),
  tailAt = (SELECT t.endsAt FROM TranscriptTail t
    WHERE t.accountId = Transcript.accountId AND t.session = Transcript.session);

DROP TABLE TranscriptTail;
