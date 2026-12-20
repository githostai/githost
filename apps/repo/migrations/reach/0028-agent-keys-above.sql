-- Whether an agent below one has a saved key, in one seek (reach-sql.ts hasAgentKeysBelow): for each
-- agent with a row in agent_keys, a row for each account in its chain (accounts.chain, its maker first,
-- up to its person), or one for 0 while its chain isn't known here (unread, unreadable, or its account
-- gone), which counts it below every agent, as "never too few" asks. At most 9 rows an agent
-- (MAX_CLAIMS_CHAIN). Kept by triggers on agent_keys and on accounts, so it follows both whichever
-- writes first: a key noted before the agent's chain arrives, a chain that changes as the agent moves.
CREATE TABLE agent_keys_above (
  agent_id INTEGER NOT NULL,
  above_id INTEGER NOT NULL,
  PRIMARY KEY (agent_id, above_id)
) WITHOUT ROWID;

CREATE INDEX agent_keys_above_by_above ON agent_keys_above (above_id, agent_id);

-- Its first key: its chain's accounts, or 0. Later ones find its rows there already.
CREATE TRIGGER agent_keys_above_ai AFTER INSERT ON agent_keys BEGIN
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.agent_id, c.value FROM accounts a,
      json_each(CASE WHEN (CASE WHEN json_valid(a.chain) THEN json_type(a.chain) END) IS 'array' THEN a.chain ELSE '[]' END) c
    WHERE a.account_id = new.agent_id;
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.agent_id, 0 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = new.agent_id
      AND (CASE WHEN json_valid(a.chain) THEN json_type(a.chain) END) IS 'array');
END;

-- Its last key gone: nothing of its is above anyone.
CREATE TRIGGER agent_keys_above_ad AFTER DELETE ON agent_keys
WHEN NOT EXISTS (SELECT 1 FROM agent_keys WHERE agent_id = old.agent_id) BEGIN
  DELETE FROM agent_keys_above WHERE agent_id = old.agent_id;
END;

-- A key holder's chain arrives or changes, or its account comes or goes: its rows say the chain anew.
-- Only an agent holds keys (ReachKeysOps.noteAgentKeys), so a person's row reads nothing here.
CREATE TRIGGER agent_keys_above_account_ai AFTER INSERT ON accounts
WHEN new.account_id >= 1073741824 AND EXISTS (SELECT 1 FROM agent_keys WHERE agent_id = new.account_id) BEGIN
  DELETE FROM agent_keys_above WHERE agent_id = new.account_id;
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.account_id, c.value FROM
      json_each(CASE WHEN (CASE WHEN json_valid(new.chain) THEN json_type(new.chain) END) IS 'array' THEN new.chain ELSE '[]' END) c;
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.account_id, 0 WHERE (CASE WHEN json_valid(new.chain) THEN json_type(new.chain) END) IS NOT 'array';
END;

CREATE TRIGGER agent_keys_above_account_au AFTER UPDATE OF chain ON accounts
WHEN new.account_id >= 1073741824 AND EXISTS (SELECT 1 FROM agent_keys WHERE agent_id = new.account_id) BEGIN
  DELETE FROM agent_keys_above WHERE agent_id = new.account_id;
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.account_id, c.value FROM
      json_each(CASE WHEN (CASE WHEN json_valid(new.chain) THEN json_type(new.chain) END) IS 'array' THEN new.chain ELSE '[]' END) c;
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.account_id, 0 WHERE (CASE WHEN json_valid(new.chain) THEN json_type(new.chain) END) IS NOT 'array';
END;

CREATE TRIGGER agent_keys_above_account_ad AFTER DELETE ON accounts
WHEN old.account_id >= 1073741824 AND EXISTS (SELECT 1 FROM agent_keys WHERE agent_id = old.account_id) BEGIN
  DELETE FROM agent_keys_above WHERE agent_id = old.account_id;
  INSERT INTO agent_keys_above (agent_id, above_id) VALUES (old.account_id, 0);
END;

-- What's kept already, from the rows as they stand.
INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
  SELECT k.agent_id, c.value FROM (SELECT DISTINCT agent_id FROM agent_keys) k
    JOIN accounts a ON a.account_id = k.agent_id,
    json_each(CASE WHEN (CASE WHEN json_valid(a.chain) THEN json_type(a.chain) END) IS 'array' THEN a.chain ELSE '[]' END) c;

INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
  SELECT k.agent_id, 0 FROM (SELECT DISTINCT agent_id FROM agent_keys) k
  WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = k.agent_id
    AND (CASE WHEN json_valid(a.chain) THEN json_type(a.chain) END) IS 'array');
