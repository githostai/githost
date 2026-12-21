-- Who retired this agent, by account (an agent's owner beside it): the events that hand its work on
-- name them as who did it (githost#723). NULL for a retirement before this, or one nobody named did.
ALTER TABLE TreeState ADD COLUMN retiredById INTEGER;
ALTER TABLE TreeState ADD COLUMN retiredByOwner INTEGER;
