-- An agent with no live session already: the run that ended is its newest session moment
-- (timeline_session, in this object), when that's an end or a failure, and its cause what that
-- moment's word says, as momentEnding reads it. Where the moment's words would name more (a start
-- that failed for want of a machine, say), the general key stands. A newest moment of any other kind
-- disagrees with the row's none, and is left for its Account to tell. A row its Account told already
-- (run_last set) keeps what it was told: that cause is exact.
WITH m AS (
  SELECT account_id, session, moment, why, detail,
    row_number() OVER (PARTITION BY account_id ORDER BY at DESC, seq DESC) AS n
  FROM timeline_session
)
UPDATE agent_listing SET
  run_last = m.session,
  run_cause = CASE m.moment
    WHEN 'failed' THEN
      CASE m.why WHEN 'turn' THEN 'turn-refused' WHEN 'wake-refused' THEN 'wake-refused'
        ELSE 'start-failed' END
    ELSE CASE m.why
      WHEN 'stopped' THEN
        CASE WHEN m.detail LIKE 'stopped, not confirmed%' OR m.detail LIKE 'stopped; its runner didn''t%'
          THEN 'stop-unconfirmed' ELSE 'stopped' END
      WHEN 'retired' THEN 'retired'
      WHEN 'revoked' THEN 'revoked'
      WHEN 'renewed' THEN 'renewed'
      WHEN 'budget' THEN 'budget'
      WHEN 'start' THEN 'start-failed'
      WHEN 'runner-lost' THEN 'machine-lost'
      ELSE 'ended'
    END
  END
FROM m
WHERE m.n = 1 AND m.moment IN ('ended', 'failed') AND m.account_id = agent_listing.account_id
  AND agent_listing.run_state = 'none' AND agent_listing.run_last IS NULL;
