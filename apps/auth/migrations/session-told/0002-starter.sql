-- Whom the agent's live session was started for, as the computer's owner was last told (githost#1037): it changes on the
-- same computer when somebody else renews the agent or takes it over. Null: never told, so an agent already on a
-- computer tells it at its next change.
ALTER TABLE SessionState ADD COLUMN toldStarter INTEGER;
