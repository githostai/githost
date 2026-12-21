-- A start held on its person, as the codespace's or computer's queue says (PUT /session/machine-ask): whom
-- it waits on, on which machine and why, as JSON (Session.MachineAsk). Null while nothing holds a start on
-- a person; the queue says again when it changes, so nothing is filled here.
ALTER TABLE SessionState ADD COLUMN machineAsk TEXT;
