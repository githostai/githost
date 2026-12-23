-- Where the money went (githost#388): what each agent spent itself, and on what, by quarter hour over the
-- last 32 days (tenant/spent). account_id 0 is the owner's whole team. quarters is JSON {"<quarters since
-- 1970>": micro-dollars}, only those something was spent in; kept is their sum, recent the sum of the two
-- UTC days ending last_day, and last_day the last UTC day something was spent in, each as of when the row
-- was last written: they pick the rows a read looks at, and what it answers is added up from quarters.
CREATE TABLE agent_spent (
  account_id INTEGER PRIMARY KEY,
  quarters TEXT NOT NULL,
  kept INTEGER NOT NULL,
  recent INTEGER NOT NULL,
  last_day INTEGER NOT NULL
) STRICT;
CREATE INDEX agent_spent_kept ON agent_spent (kept) WHERE account_id > 0;
-- Those that spent most lately, and the rows to let go.
CREATE INDEX agent_spent_recent ON agent_spent (last_day, recent);

-- The same by what it went to: an issue's `owner/name#12`, a goal's words in double quotes, '' for no
-- goal, or '?' for what nobody said. An account's rows add up to its row above.
CREATE TABLE agent_spent_on (
  account_id INTEGER NOT NULL,
  goal TEXT NOT NULL,
  quarters TEXT NOT NULL,
  kept INTEGER NOT NULL,
  recent INTEGER NOT NULL,
  last_day INTEGER NOT NULL,
  PRIMARY KEY (account_id, goal)
) STRICT, WITHOUT ROWID;
CREATE INDEX agent_spent_on_kept ON agent_spent_on (account_id, kept);
CREATE INDEX agent_spent_on_recent ON agent_spent_on (account_id, last_day, recent);
CREATE INDEX agent_spent_on_last ON agent_spent_on (last_day);

-- What a listing row heard and the next step adds up, by what for: JSON as the rows' own goals.
ALTER TABLE agent_listing ADD COLUMN spend_pending_on TEXT;

-- The nine days already kept: an agent's row there has everyone below it too, so its own is that less
-- what each agent right below it has (a path is its parent's and 16 characters more). What it went to
-- wasn't kept, so it's '?'.
INSERT INTO agent_spent (account_id, quarters, kept, recent, last_day)
WITH held AS MATERIALIZED (
  SELECT l.path AS path, (l.spend_through - 8) * 96 + q.key AS quarter, q.value AS usd
  FROM agent_listing l, json_each(l.spend_quarters) q
  WHERE l.spend_total > 0 AND l.spend_quarters IS NOT NULL AND q.value > 0
), own AS (
  SELECT path, quarter, sum(usd) AS usd FROM (
    SELECT path, quarter, usd FROM held
    UNION ALL
    SELECT substr(path, 1, length(path) - 16), quarter, -usd FROM held WHERE length(path) > 32
  ) GROUP BY path, quarter HAVING sum(usd) > 0
)
SELECT l.account_id, json_group_object(CAST(o.quarter AS TEXT), o.usd), sum(o.usd), 0, max(o.quarter) / 96
FROM own o JOIN agent_listing l ON l.path = o.path GROUP BY l.account_id;

INSERT INTO agent_spent (account_id, quarters, kept, recent, last_day)
SELECT 0, json_group_object(CAST((t.through - 8) * 96 + q.key AS TEXT), q.value), sum(q.value), 0,
  max((t.through - 8) * 96 + q.key) / 96
FROM agent_spend_total t, json_each(t.quarters) q
WHERE t.quarters IS NOT NULL AND q.value > 0 HAVING count(*) > 0;

UPDATE agent_spent SET recent = (
  SELECT sum(q.value) FROM json_each(agent_spent.quarters) q
  WHERE CAST(q.key AS INTEGER) >= (agent_spent.last_day - 1) * 96
);

INSERT INTO agent_spent_on (account_id, goal, quarters, kept, recent, last_day)
SELECT account_id, '?', quarters, kept, recent, last_day FROM agent_spent;

-- Counting may have begun before the nine days filled here, and what was spent before them isn't in these
-- tables: since when they have everything, where that's later than agent_spend_total's own since.
ALTER TABLE agent_spend_total ADD COLUMN spent_since INTEGER;
UPDATE agent_spend_total SET spent_since = (through - 8) * 86400000
WHERE through IS NOT NULL AND since < (through - 8) * 86400000;
