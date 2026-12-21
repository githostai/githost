-- The team's money counts live agents only: a revoked agent can spend none of what's left of its
-- budget (auth ends its every call, as a retired one's), so it's neither money left nor an agent
-- with a budget (githost/githost#699). Counted again once, as SpendSql.moneyOf counts each row: a
-- row not yet heard from (spent null) counts nothing; one with no budget, made by a person (its
-- path two segments of 16), is unlimited; any other is limited, and leaves what it hasn't spent
-- or given its reports.
UPDATE agent_spend_total SET
  left = (SELECT COALESCE(SUM(max(0, budget - spent - coalesce(allotted, 0))), 0) FROM agent_listing
    WHERE revoked_at IS NULL AND spent IS NOT NULL AND budget IS NOT NULL),
  limited = (SELECT COUNT(*) FROM agent_listing
    WHERE revoked_at IS NULL AND spent IS NOT NULL AND budget IS NOT NULL),
  unlimited = (SELECT COUNT(*) FROM agent_listing
    WHERE revoked_at IS NULL AND spent IS NOT NULL AND budget IS NULL AND length(path) <= 32);
