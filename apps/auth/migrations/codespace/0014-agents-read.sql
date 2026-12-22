-- How many agents are there is read from RunnerPlacement, where each one's live session is kept. Nothing ever
-- wrote this count, so it said none for every codespace.
ALTER TABLE Codespace DROP COLUMN agents;
