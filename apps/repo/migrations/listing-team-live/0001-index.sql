-- Whether anybody below a lead is at work, read each time Home opens (githost#157): only the agents with a session up are in
-- it, so a team that has all stopped costs nothing to look through, however large. Whether each is in a turn stays on
-- its row: that changes with every turn, and here it would be a write each time.
CREATE INDEX agent_listing_team_live ON agent_listing (path) WHERE run_state IN ('starting', 'running');
