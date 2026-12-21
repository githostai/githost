-- An agent's own lists follow when it ends or is back (agent_reach_marks); its trigger on agent_grants went
-- with that table (reach 0037).
CREATE TRIGGER agent_reach_standing_au AFTER UPDATE OF state ON agent_standing WHEN new.state <> old.state BEGIN
  INSERT INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = new.account_id
    AND NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;
