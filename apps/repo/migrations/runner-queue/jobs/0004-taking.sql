-- A runner holds up to MAX_OPEN_JOBS (1,000) open, not the few 0002 took it for: so what's asked of one
-- agent's or one session's jobs, or of those a full runner can still run, has an index of its own again.
-- What a take, and a socket's connect, ask of the open jobs: the next one the runner may run, which is
-- its agent's first open job. With these the answer is the first that fits, read in order, where the
-- open jobs were read whole on every take and on every job a connect hands (up to 1,000 each time).
-- An agent's earlier open job, a row away.
CREATE INDEX jobs_open_agent ON jobs (agent_id, seq) WHERE state != 'done';
-- The stops and retires, which go first, oldest first.
CREATE INDEX jobs_ends ON jobs (seq) WHERE state != 'done' AND kind IN ('stop', 'retire');
-- The jobs a full runner may still run (not a start, wake or resume, which need room), oldest first.
CREATE INDEX jobs_roomless ON jobs (seq)
  WHERE state != 'done' AND kind NOT IN ('start', 'wake', 'resume');
-- A session's jobs, open or done: what a report, a stop and an enqueue ask of each session it names.
CREATE INDEX jobs_session ON jobs (session, seq);
-- The starts waiting for a place, which placement counts up to the runner's capacity.
CREATE INDEX jobs_waiting ON jobs (seq) WHERE state = 'queued' AND kind IN ('start', 'resume');
