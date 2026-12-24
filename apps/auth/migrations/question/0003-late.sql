-- A question of the agent's own can be answered after its session fell asleep (githost/githost#1004). Whose computer or
-- codespace it was asked on, so that later still only they read and answer it: null for one asked before this, or on
-- githost's own machine, and neither is kept that long.
ALTER TABLE Question ADD COLUMN whose INTEGER;
-- When it was answered so late that the agent hears of it as a message. Null: it wasn't.
ALTER TABLE Question ADD COLUMN lateAt INTEGER;
CREATE INDEX QuestionLate ON Question (askedAt) WHERE endedAt IS NOT NULL AND (input IS NOT NULL OR words IS NOT NULL);
