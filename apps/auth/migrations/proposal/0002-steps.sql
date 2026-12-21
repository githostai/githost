-- A start's steps run from this object's queue (src/proposal/proposal-steps.ts), so no request holds them.
-- The press they follow from (Audit.Cause, JSON).
ALTER TABLE Proposal ADD COLUMN cause TEXT;
-- The step asked for and not yet answered (Proposal.Trying, JSON).
ALTER TABLE Proposal ADD COLUMN trying TEXT;
-- Why it stopped partway (Proposal.Stopped, JSON); null while it goes on.
ALTER TABLE Proposal ADD COLUMN stopped TEXT;
-- One a request left partway has no step queued: it says so, and pressing again goes on.
UPDATE Proposal SET stopped = '{"at":"form","why":"It didn''t finish. Go on from here."}'
WHERE plan IS NOT NULL AND doneAt IS NULL;
ALTER TABLE Proposal DROP COLUMN hold;
ALTER TABLE Proposal DROP COLUMN heldUntil;
