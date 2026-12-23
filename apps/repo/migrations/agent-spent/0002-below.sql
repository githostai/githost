-- What the agents under one spent, all the way down, beside what it spent itself (githost#388): the same
-- quarters, so the Spend page can say both of a lead. A row is written for either from now on, and last_day is
-- the last UTC day of either; kept and recent stay its own.
ALTER TABLE agent_spent ADD COLUMN below TEXT NOT NULL DEFAULT '{}';

-- The nine days its listing row keeps with everyone below it, less its own.
UPDATE agent_spent SET below = (
  SELECT json_group_object(
    CAST((l.spend_through - 8) * 96 + q.key AS TEXT),
    q.value - coalesce(json_extract(agent_spent.quarters, '$."' || ((l.spend_through - 8) * 96 + q.key) || '"'), 0)
  ) FILTER (
    WHERE q.value > coalesce(json_extract(agent_spent.quarters, '$."' || ((l.spend_through - 8) * 96 + q.key) || '"'), 0)
  )
  FROM agent_listing l, json_each(l.spend_quarters) q
  WHERE l.account_id = agent_spent.account_id AND l.spend_total > 0 AND l.spend_quarters IS NOT NULL
)
WHERE account_id > 0;

-- One that spent nothing itself has no row yet, though those below it did.
INSERT INTO agent_spent (account_id, quarters, below, kept, recent, last_day)
SELECT l.account_id, '{}', json_group_object(CAST((l.spend_through - 8) * 96 + q.key AS TEXT), q.value), 0, 0, l.spend_through
FROM agent_listing l, json_each(l.spend_quarters) q
WHERE l.spend_total > 0 AND l.spend_quarters IS NOT NULL AND q.value > 0
  AND NOT EXISTS (SELECT 1 FROM agent_spent s WHERE s.account_id = l.account_id)
GROUP BY l.account_id;
