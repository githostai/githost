-- Where the last thing the agent said is in a session's conversation, and when it was written (githost/githost#157):
-- an agent that has stopped may have said why there and nowhere else. A place only, never the words: they're read
-- from the transcript itself, by whoever may read it. Null: nothing said since this was kept.
ALTER TABLE Transcript ADD COLUMN wordsAt INTEGER;
ALTER TABLE Transcript ADD COLUMN wordsStart INTEGER;
ALTER TABLE Transcript ADD COLUMN wordsLength INTEGER;
-- When githost next asked it to say its status, since those words; and whether the turn it's in began so, with nothing
-- done in it but that. What it says there is about its status, so it's kept for no last words (githost/githost#1032).
ALTER TABLE Transcript ADD COLUMN remindedAt INTEGER;
ALTER TABLE Transcript ADD COLUMN inReminder INTEGER NOT NULL DEFAULT 0;
