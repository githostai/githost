-- The agents nothing limits (githost#1134): a person made each, and neither gave it a budget nor stopped it. Those it
-- made spend without a limit too, unless one has a budget of its own.
CREATE INDEX agent_listing_no_limit ON agent_listing (account_id)
  WHERE budget IS NULL AND revoked_at IS NULL AND stopped_at IS NULL AND length(path) <= 32;
