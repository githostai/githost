-- Where the last thing the agent said is in a session's conversation, and when it was written (githost/githost#157):
-- an agent that has stopped may have said why there and nowhere else. A place only, never the words: they're read
-- from the transcript itself, by whoever may read it. Null: nothing said since this was kept.
ALTER TABLE Transcript ADD COLUMN wordsAt INTEGER;
ALTER TABLE Transcript ADD COLUMN wordsStart INTEGER;
ALTER TABLE Transcript ADD COLUMN wordsLength INTEGER;
