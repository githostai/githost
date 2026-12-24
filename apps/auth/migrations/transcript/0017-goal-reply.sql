-- Where the agent's reply is, once githost asked about its goal after its last words (githost/githost#1032): it's written
-- to githost, so those words stay its last, and this goes under them. A place only, as they are. Null: no such reply.
-- inReminder also says which: 1 where githost asked for its status, 2 where it asked about its goal.
ALTER TABLE Transcript ADD COLUMN replyAt INTEGER;
ALTER TABLE Transcript ADD COLUMN replyStart INTEGER;
ALTER TABLE Transcript ADD COLUMN replyLength INTEGER;
-- When it was last given something to do or to answer, by anybody but githost's own asking: words from before that are
-- no answer to it. Null: not since this was kept.
ALTER TABLE Transcript ADD COLUMN givenAt INTEGER;
