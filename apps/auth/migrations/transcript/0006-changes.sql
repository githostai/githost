-- What a session's agent had changed and not pushed when its runner last looked: file names and line
-- counts, never contents (transcript-changes.ts), as JSON. On the transcript's row because it has the
-- conversation's readers and goes when the conversation does. `changesAt` is when githost took it.
-- Both are null until a first look, and again once the conversation is deleted.
ALTER TABLE Transcript ADD COLUMN changes TEXT;
ALTER TABLE Transcript ADD COLUMN changesAt INTEGER;
