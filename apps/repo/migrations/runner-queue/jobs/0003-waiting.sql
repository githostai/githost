-- Two questions a runner's queue asks of its open jobs on every ask for a container: whether any job
-- waiting to be taken ends a session, and when the next lease runs out. Each is a row or two from these,
-- however many jobs are open, where the open jobs were read whole.
CREATE INDEX jobs_leased ON jobs (lease_until) WHERE state = 'leased';
CREATE INDEX jobs_ending ON jobs (state, lease_until)
  WHERE state != 'done' AND kind IN ('stop', 'retire', 'remove');
