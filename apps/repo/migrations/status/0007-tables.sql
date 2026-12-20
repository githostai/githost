-- The status aspect (src/tenant/status/): what the agents homed here said they were on, one row each
-- time, kept for as long as the Tenant is. A row never changes, so a belief in it can be pointed at
-- by its status and its position in `assuming`. What an agent did is actor_feed's (views), joined
-- with this by agent and time and by nothing else.
CREATE TABLE status (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  agent_id INTEGER NOT NULL,
  -- Who had made the agent when it spoke (its chain's first link), so one creator's agents read as
  -- one index range; null when its home had no chain for it.
  creator_id INTEGER,
  -- The agent's session, when its credential was the session's own; null otherwise, never guessed.
  session TEXT,
  text TEXT NOT NULL,
  -- The issue it named: the repository (its id, and its name as the agent wrote it), and a number or
  -- an issue file's path. Only ever the agent's own word: an issue githost works out isn't kept here.
  issue_repo_id INTEGER,
  issue_repo TEXT,
  issue_number INTEGER,
  issue_path TEXT,
  -- A status removed: its words are gone (text and assuming are emptied), and its place stays, with who
  -- removed it and when, so what points at it still points at something.
  removed_by INTEGER,
  removed_at INTEGER,
  -- A status is also its account's GitHub user status (UserStatus): the newest one is what
  -- `user { status }` answers, with GitHub's emoji, expiry and "busy" beside the words. The `status`
  -- tool sets none of the three.
  emoji TEXT,
  expires_at INTEGER,
  limited INTEGER NOT NULL DEFAULT 0,
  -- When its account cleared its user status, on the newest status there was then: neither that one nor
  -- any before it is what the account is on, and each stays in its history.
  cleared_at INTEGER,
  -- Who reads it past whoever answers for its account (GitHub's scope): `public`, anyone, as a person's
  -- is by default; `org`, the people and agents of scope_org_id. Null for nobody more, as everything an
  -- agent says is unless it names an organization: then the repositories given a copy say who reads it.
  scope TEXT CHECK (scope IN ('public', 'org')),
  scope_org_id INTEGER,
  -- The other repositories a status's words name that are given a copy of it (said/), by id: a JSON list.
  -- The issue's own, issue_repo_id, isn't in it. Written when it's said, before any copy is sent, so a
  -- removal reaches each. '[]' where it went to its issue's repository alone.
  copies TEXT NOT NULL DEFAULT '[]',
  CHECK ((issue_repo_id IS NULL AND issue_repo IS NULL AND issue_number IS NULL AND issue_path IS NULL)
    OR (issue_repo_id IS NOT NULL AND issue_repo IS NOT NULL AND (issue_number IS NULL) <> (issue_path IS NULL)))
);

CREATE INDEX status_agent ON status (agent_id, seq);

CREATE INDEX status_creator ON status (creator_id, seq);
