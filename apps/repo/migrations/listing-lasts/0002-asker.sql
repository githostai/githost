-- The starts that wait for somebody's own computer, by whom they wait for. What that person asked for as they started the
-- agent is no goal of its until it begins, so the page with everything they've asked for finds it here (githost#1169).
-- It holds only the starts that wait now: a few, and an agent at work writes nothing to it.
CREATE INDEX agent_listing_starts ON agent_listing (run_asks, run_asks_at) WHERE run_asks_lasts = 1;
