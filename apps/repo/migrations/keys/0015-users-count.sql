-- The list of keys names each key's first agents and how many it has (keys-sql.ts selectFirstUsers). Read from
-- keys_users whole, that was every giving of every key: 10,701 rows at MAX_KEYS keys of MAX_USERS agents
-- (githost#220). Each key keeps its count here, and its givings are indexed in the order the list names them,
-- so the list reads a row a key and its first few: 1,101 rows at the caps, with what else it shows.

-- How many givings the key has (a row of keys_users each, so an agent given it both by a person and by
-- another agent counts twice, as the list always counted): kept by the triggers below as a giving comes
-- and goes. The audit trigger on keys_saved's update fires only for what a person changed, so this writes
-- no entry. Nothing may write keys_users with REPLACE: it fires the insert trigger without the delete
-- one, and the count drifts.
ALTER TABLE keys_saved ADD COLUMN users INTEGER NOT NULL DEFAULT 0;

UPDATE keys_saved SET users = (SELECT COUNT(*) FROM keys_users u WHERE u.number = keys_saved.number);

CREATE TRIGGER keys_users_count_ai AFTER INSERT ON keys_users BEGIN
  UPDATE keys_saved SET users = users + 1 WHERE number = new.number;
END;

CREATE TRIGGER keys_users_count_ad AFTER DELETE ON keys_users BEGIN
  UPDATE keys_saved SET users = users - 1 WHERE number = old.number;
END;

-- A key's givings in the order its page and the list name them: the first few without reading the rest.
CREATE INDEX keys_users_given ON keys_users (number, given_at, agent_id);
