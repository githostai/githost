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
  by_id INTEGER NOT NULL,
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
