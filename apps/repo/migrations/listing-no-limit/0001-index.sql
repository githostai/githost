-- The agents nothing limits (githost#1134): a person made each, and gave it no budget. Those that are up come first, then
-- the stopped ones that made any, which count only while one of those goes on (the next index).
CREATE INDEX agent_listing_no_limit ON agent_listing (stopped_at)
  WHERE budget IS NULL AND revoked_at IS NULL AND length(path) <= 32
  AND (stopped_at IS NULL OR created > 0);

-- An agent another made, that's up and has no budget of its own. However the one above was stopped, this one spends from
-- its budget, or without a limit where it has none: it was left running, started again, or joined since.
CREATE INDEX agent_listing_goes_on ON agent_listing (path)
  WHERE budget IS NULL AND revoked_at IS NULL AND stopped_at IS NULL AND length(path) > 32;
