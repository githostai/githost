-- An agent with no live session already: the run that ended is its newest ended session moment
-- (timeline_session, in this object), and its cause what that moment's word says. Where the moment's
-- words would name more (a start that failed for want of a machine, say), the general key stands.
-- Its Account tells the exact cause the next time anything about it changes.
WITH e AS (
  SELECT account_id, session, why, detail,
    row_number() OVER (PARTITION BY account_id ORDER BY at DESC, seq DESC) AS n
  FROM timeline_session WHERE moment = 'ended'
)
UPDATE agent_listing SET
  run_last = e.session,
  run_cause = CASE e.why
    WHEN 'stopped' THEN
      CASE WHEN e.detail LIKE 'stopped, not confirmed%' OR e.detail LIKE 'stopped; its runner didn''t%'
        THEN 'stop-unconfirmed' ELSE 'stopped' END
    WHEN 'retired' THEN 'retired'
    WHEN 'revoked' THEN 'revoked'
    WHEN 'renewed' THEN 'renewed'
    WHEN 'budget' THEN 'budget'
    WHEN 'start' THEN 'start-failed'
    WHEN 'runner-lost' THEN 'machine-lost'
    ELSE 'ended'
  END
FROM e
WHERE e.n = 1 AND e.account_id = agent_listing.account_id AND agent_listing.run_state = 'none';
