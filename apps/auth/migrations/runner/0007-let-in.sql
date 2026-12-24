-- On whose right each agent came onto the computer it runs on (githost#1037), so taking them off its list can say which
-- agents there are theirs. It allows and refuses nothing.
-- startedBy: whom its live session was started for, a person or an agent, as its home told it.
-- letIn: whoever added the computer or was on its list then; for an agent started beside another, that one's.
-- Null, both: githost doesn't know, as for a session from before this until its agent's next change tells it.
ALTER TABLE RunnerPlacement ADD COLUMN startedBy INTEGER;
ALTER TABLE RunnerPlacement ADD COLUMN letIn INTEGER;
