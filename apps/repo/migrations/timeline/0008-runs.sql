-- Each agent's runs as told (account/run): one row each time its state, session or cause changes,
-- at the run's own since, so an end and the start after it, told together, keep their order. An
-- ended run's session is the one that ended. This is the timeline's session history, read by the
-- run's words (causes.ts), in place of timeline_session's moments.
CREATE TABLE timeline_run (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  session TEXT NOT NULL,
  state TEXT NOT NULL,
  cause TEXT,
  at INTEGER NOT NULL
);

CREATE INDEX timeline_run_at ON timeline_run (account_id, at, seq);

CREATE INDEX timeline_run_of ON timeline_run (account_id, session, at, seq);

-- The moments kept so far, carried across as runs: started and resumed are running; waiting is
-- asleep on the limit; a refused turn or wake is asleep with its cause; a failed start and every end
-- are none, with the cause the moment's word names, as the listing's fill reads it
-- (listing-run-cause/0002). A Remote Control link is no change of the run, and isn't carried.
INSERT INTO timeline_run (account_id, session, state, cause, at)
SELECT account_id, session,
  CASE
    WHEN moment IN ('started', 'resumed') THEN 'running'
    WHEN moment = 'waiting' THEN 'asleep'
    WHEN moment = 'failed' AND why IN ('turn', 'wake-refused') THEN 'asleep'
    ELSE 'none'
  END,
  CASE moment
    WHEN 'waiting' THEN 'limit'
    WHEN 'failed' THEN
      CASE why WHEN 'turn' THEN 'turn-refused' WHEN 'wake-refused' THEN 'wake-refused'
        ELSE 'start-failed' END
    WHEN 'ended' THEN
      CASE why
        WHEN 'stopped' THEN
          CASE WHEN detail LIKE 'stopped, not confirmed%' OR detail LIKE 'stopped; its runner didn''t%'
            THEN 'stop-unconfirmed' ELSE 'stopped' END
        WHEN 'retired' THEN 'retired'
        WHEN 'revoked' THEN 'revoked'
        WHEN 'renewed' THEN 'renewed'
        WHEN 'budget' THEN 'budget'
        WHEN 'start' THEN 'start-failed'
        WHEN 'runner-lost' THEN 'machine-lost'
        ELSE 'ended'
      END
  END,
  at
FROM timeline_session
WHERE moment != 'remote-control'
ORDER BY seq;
