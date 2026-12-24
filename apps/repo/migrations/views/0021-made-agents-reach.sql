-- An agent another agent made is counted by its own repositories at other owners, where it was counted by those of the
-- agent above it that a person made (githost#1003). Each is marked once, so its count is written again.
INSERT OR IGNORE INTO agent_reach_marks (account_id) SELECT account_id FROM made_agents;
