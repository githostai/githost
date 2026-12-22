-- The pictures an agent looked at (githost/githost#764), beside its conversation and never in it: a line
-- there names a picture by the SHA-256 of its bytes. The bytes are in R2 with the conversation's parts, and an
-- agent keeps its last MAX_PICTURES, whichever sessions they're of.
CREATE TABLE TranscriptPicture (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  -- Its R2 object, a key of its own each time: one looked at again after it was let go never has the
  -- key that's about to be deleted.
  objectKey TEXT NOT NULL,
  -- What its first bytes say it is.
  type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  -- When it was last looked at.
  seenAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, session, sha256)
) WITHOUT ROWID;

CREATE INDEX TranscriptPictureSeen ON TranscriptPicture (accountId, seenAt);
