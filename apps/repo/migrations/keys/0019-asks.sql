-- An agent asks for a key of its repository's, or of whoever it belongs to (githost#757). `work_repo_id`: where it was
-- working as it asked, for a reader who may open it. `line`: where the ask's line stands in the Inboxes of those told
-- (Keys.AskLine, as JSON), so what becomes of the ask reaches the same line.
ALTER TABLE keys_asks ADD COLUMN work_repo_id INTEGER;
ALTER TABLE keys_asks ADD COLUMN line TEXT;

-- An ask that's over, given or declined: its page still opens and says how, by whom and when. The latest few stay.
CREATE TABLE keys_asks_over (
  id INTEGER PRIMARY KEY,
  agent_id INTEGER NOT NULL,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  place TEXT NOT NULL,
  why TEXT NOT NULL,
  asked_at INTEGER NOT NULL,
  told TEXT NOT NULL,
  work_repo_id INTEGER,
  line TEXT,
  over_at INTEGER NOT NULL,
  -- Null: nobody's answer. The repository changed hands or went, so it's told of and shown to nobody else.
  by_id INTEGER,
  -- 1: the agent was given the key. 0: declined, `because` in the words of whoever said no, when they said why.
  given INTEGER NOT NULL,
  because TEXT,
  -- 1 until those told, and an agent that was refused, have heard (keys-asks-tell.ts).
  untold INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX keys_asks_untold ON keys_asks_over (id) WHERE untold = 1;

-- What became of the key in the machine the agent was running in as it was given: `there_at` when that was heard, and
-- `there` why it isn't set there (Inbound.KeyNotSet), or null when it is. Given again, it's not known again.
ALTER TABLE keys_users ADD COLUMN there_at INTEGER;
ALTER TABLE keys_users ADD COLUMN there TEXT;

-- Noting that isn't a giving: only what a giving says writes its entry, and marks its agent's home to hear of it.
DROP TRIGGER audit_keys_users_au;
CREATE TRIGGER audit_keys_users_au
AFTER UPDATE OF from_id, owner_id, given_by, given_at, until, may_pass_on ON keys_users BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'account', new.agent_id, 'key', scope || '.' || new.number,
    json_object('from', nullif(old.from_id, 0), 'givenBy', old.given_by, 'givenAt', old.given_at,
      'until', old.until, 'mayPassOn', json(iif(old.may_pass_on, 'true', 'false'))),
    json_object('from', nullif(new.from_id, 0), 'givenBy', new.given_by, 'givenAt', new.given_at,
      'until', new.until, 'mayPassOn', json(iif(new.may_pass_on, 'true', 'false'))) FROM keys_home;
END;
DROP TRIGGER keys_homes_out_au;
CREATE TRIGGER keys_homes_out_au
AFTER UPDATE OF from_id, owner_id, given_by, given_at, until, may_pass_on ON keys_users BEGIN
  INSERT INTO keys_homes_out (owner_id, agent_id, number, marks) VALUES (new.owner_id, new.agent_id, new.number, 1)
    ON CONFLICT (owner_id, agent_id, number) DO UPDATE SET marks = marks + 1;
END;
