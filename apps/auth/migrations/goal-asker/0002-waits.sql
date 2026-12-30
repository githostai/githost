-- Whether being told may wait for the asker's next turn: 1 where it only named this agent in an issue or a comment, and
-- never said that it needs an answer (asker-ops.ts, githost#1198). Those kept before this wake their asker, as they did.
ALTER TABLE GoalAsker ADD COLUMN waits INTEGER NOT NULL DEFAULT 0;
