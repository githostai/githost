-- A save (githost/githost#780), asked of the machine an agent left, starts it as an end does.
DROP INDEX jobs_ending;
CREATE INDEX jobs_ending ON jobs (state, lease_until)
  WHERE state != 'done' AND kind IN ('stop', 'retire', 'remove', 'save');
