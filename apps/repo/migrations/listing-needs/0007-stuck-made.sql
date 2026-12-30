-- The agents one account made that can't go on (githost#1178), for the lead whose move they are. Found under the person
-- their chain starts at, a lead with three of them read every agent of that person's that needs somebody.
CREATE INDEX agent_listing_stuck_made ON agent_listing (creator_id, account_id) WHERE needs = 'stuck';
