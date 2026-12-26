-- The agents nothing limits (githost#1134): a person made each, and gave it no budget. Those it made spend without a
-- limit too, unless one has a budget of its own. A stop without those under it (stopped_top null) leaves them running, so
-- one that made any still counts then; stopped together, none of them spends.
CREATE INDEX agent_listing_no_limit ON agent_listing (account_id)
  WHERE budget IS NULL AND revoked_at IS NULL AND length(path) <= 32
  AND (stopped_at IS NULL OR (stopped_top IS NULL AND created > 0));
