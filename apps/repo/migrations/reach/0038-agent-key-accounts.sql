-- Saved keys above one repository (githost#757), at the agent's home. agent_keys stays as it is, since the version
-- before this one names its whole primary key: what's new is beside it.

-- The accounts whose key somebody has let the agent use (a person's, or its organization's), written before the
-- use is. As agent_keys: never taken as a use, and it stays when the use goes, so it can be too many and never
-- too few.
CREATE TABLE agent_key_accounts (
  agent_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  PRIMARY KEY (agent_id, account_id)
) WITHOUT ROWID;

-- The name of each key the agent may use, by the scope that has it (`r12`, `a5`), as that scope's keys object last
-- said: what tells a page which key of one name is the nearer. Only for showing. Which keys an agent starts with,
-- and whether it may use one, are asked of the keys objects. A key given to a repository isn't here: it names no
-- agent.
CREATE TABLE agent_key_names (
  agent_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  scope TEXT NOT NULL,
  number INTEGER NOT NULL,
  until INTEGER,
  PRIMARY KEY (agent_id, name, scope)
) WITHOUT ROWID;

-- agent_keys_above (0028) says who is above an agent that has a key: now one of an account's too. The same rows by
-- the same rule, whichever of the two tables has the agent.
CREATE TRIGGER agent_keys_above_accounts_ai AFTER INSERT ON agent_key_accounts BEGIN
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.agent_id, c.value FROM accounts a,
      json_each(CASE WHEN (CASE WHEN json_valid(a.chain) THEN json_type(a.chain) END) IS 'array' THEN a.chain ELSE '[]' END) c
    WHERE a.account_id = new.agent_id;
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.agent_id, 0 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = new.agent_id
      AND (CASE WHEN json_valid(a.chain) THEN json_type(a.chain) END) IS 'array');
END;

DROP TRIGGER agent_keys_above_ad;

CREATE TRIGGER agent_keys_above_ad AFTER DELETE ON agent_keys
WHEN NOT EXISTS (SELECT 1 FROM agent_keys WHERE agent_id = old.agent_id)
  AND NOT EXISTS (SELECT 1 FROM agent_key_accounts WHERE agent_id = old.agent_id) BEGIN
  DELETE FROM agent_keys_above WHERE agent_id = old.agent_id;
END;

CREATE TRIGGER agent_keys_above_accounts_ad AFTER DELETE ON agent_key_accounts
WHEN NOT EXISTS (SELECT 1 FROM agent_keys WHERE agent_id = old.agent_id)
  AND NOT EXISTS (SELECT 1 FROM agent_key_accounts WHERE agent_id = old.agent_id) BEGIN
  DELETE FROM agent_keys_above WHERE agent_id = old.agent_id;
END;

DROP TRIGGER agent_keys_above_account_ai;

CREATE TRIGGER agent_keys_above_account_ai AFTER INSERT ON accounts
WHEN new.account_id >= 1073741824 AND (EXISTS (SELECT 1 FROM agent_keys WHERE agent_id = new.account_id)
  OR EXISTS (SELECT 1 FROM agent_key_accounts WHERE agent_id = new.account_id)) BEGIN
  DELETE FROM agent_keys_above WHERE agent_id = new.account_id;
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.account_id, c.value FROM
      json_each(CASE WHEN (CASE WHEN json_valid(new.chain) THEN json_type(new.chain) END) IS 'array' THEN new.chain ELSE '[]' END) c;
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.account_id, 0 WHERE (CASE WHEN json_valid(new.chain) THEN json_type(new.chain) END) IS NOT 'array';
END;

DROP TRIGGER agent_keys_above_account_au;

CREATE TRIGGER agent_keys_above_account_au AFTER UPDATE OF chain ON accounts
WHEN new.account_id >= 1073741824 AND (EXISTS (SELECT 1 FROM agent_keys WHERE agent_id = new.account_id)
  OR EXISTS (SELECT 1 FROM agent_key_accounts WHERE agent_id = new.account_id)) BEGIN
  DELETE FROM agent_keys_above WHERE agent_id = new.account_id;
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.account_id, c.value FROM
      json_each(CASE WHEN (CASE WHEN json_valid(new.chain) THEN json_type(new.chain) END) IS 'array' THEN new.chain ELSE '[]' END) c;
  INSERT OR IGNORE INTO agent_keys_above (agent_id, above_id)
    SELECT new.account_id, 0 WHERE (CASE WHEN json_valid(new.chain) THEN json_type(new.chain) END) IS NOT 'array';
END;

DROP TRIGGER agent_keys_above_account_ad;

CREATE TRIGGER agent_keys_above_account_ad AFTER DELETE ON accounts
WHEN old.account_id >= 1073741824 AND (EXISTS (SELECT 1 FROM agent_keys WHERE agent_id = old.account_id)
  OR EXISTS (SELECT 1 FROM agent_key_accounts WHERE agent_id = old.account_id)) BEGIN
  DELETE FROM agent_keys_above WHERE agent_id = old.account_id;
  INSERT INTO agent_keys_above (agent_id, above_id) VALUES (old.account_id, 0);
END;
