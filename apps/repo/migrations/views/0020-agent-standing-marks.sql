-- agent_grants goes (reach 0037 took what stays of it), and its trigger with it. Here and not there: on a new
-- Tenant every reach migration runs before views 0016, which makes that trigger.
DROP TABLE agent_grants;

-- An agent's own lists follow when it ends or is back (agent_reach_marks).
CREATE TRIGGER agent_reach_standing_au AFTER UPDATE OF state ON agent_standing WHEN new.state <> old.state BEGIN
  INSERT INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = new.account_id
    AND NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;
