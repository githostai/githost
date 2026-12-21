-- What deleting the organization stops, kept as one row so its owners' confirmation reads a row
-- however many agents it has (githost/githost#362): its live agents, those with a session open or
-- not heard from, those stopping, and what its live agents still have to spend, micro-dollars:
-- each dollar once, as the team's money counts it (a budget less what it spent and what it gave
-- its reports), with a revoked agent's left out, since it can spend none of it. Moved with each
-- write to agent_listing that changes what it counts (listing-sql.ts moveCounted).
CREATE TABLE agent_listing_counts (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  agents INTEGER NOT NULL,
  working INTEGER NOT NULL,
  stopping INTEGER NOT NULL,
  budget_left INTEGER NOT NULL
);
INSERT INTO agent_listing_counts (k, agents, working, stopping, budget_left)
SELECT 1, COUNT(*),
  COALESCE(SUM(run_state IN ('starting', 'running', 'asleep', 'unheard')), 0),
  COALESCE(SUM(run_state = 'stopping'), 0),
  COALESCE(SUM(CASE WHEN spent IS NULL OR budget IS NULL THEN 0
    ELSE max(0, budget - spent - coalesce(allotted, 0)) END), 0)
FROM agent_listing WHERE revoked_at IS NULL;
