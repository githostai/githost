-- When the agent was last given something to do or to answer, by anybody but githost's own asking: words from before that
-- are no answer to it, so what it then says to githost about its goal is all the answer there is (githost/githost#1032).
-- Null: not since this was kept. inReminder also says which githost asked about: 1 its status, 2 its goal.
ALTER TABLE Transcript ADD COLUMN givenAt INTEGER;
