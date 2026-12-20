-- The said aspect (src/said/): this repository's copy of each status that named an issue here, said
-- by an agent with a role here. It's read by whoever reads the issues, as a comment is. The agent's
-- home keeps the original (the Tenant's status aspect); (home_id, status_id) names it there.
CREATE TABLE said (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  home_id INTEGER NOT NULL,
  status_id INTEGER NOT NULL,
  agent_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  text TEXT NOT NULL,
  -- The issue it named: a number, or an issue file's path. Both null only on a row that a removal
  -- made before the copy arrived.
  issue_number INTEGER,
  issue_path TEXT,
  -- 1 on the newest thing each agent said here.
  newest INTEGER NOT NULL DEFAULT 1,
  -- Removed: the words are gone (text and assuming are empty), and who and when stay.
  removed_by INTEGER,
  removed_at INTEGER,
  -- The other repositories a status's words name, by id as they were when it was said (said-names-ops.ts):
  -- a JSON list, '[]' for none. '' is a status never shown here: a name led nowhere, or there were too
  -- many to check. NULL is one from before this was kept, whose words are read instead.
  names TEXT,
  -- Who could read the repository when a status was said: its visibility then. Someone without a role
  -- here is shown only what was said while they could already read it, so a repository made public
  -- doesn't publish what was said before. NULL is one from before this was kept, which they aren't
  -- shown.
  visibility TEXT,
  -- The issue a status names first, where that's in another repository: JSON, {repoId, repo, number} or
  -- {repoId, repo, path}, the name as the agent wrote it. A #12 alone in its words is in that one. NULL
  -- where the first is here.
  first TEXT,
  UNIQUE (home_id, status_id)
);

CREATE INDEX said_number ON said (issue_number, seq) WHERE issue_number IS NOT NULL;

CREATE INDEX said_path ON said (issue_path, seq) WHERE issue_path IS NOT NULL;

CREATE INDEX said_agent ON said (agent_id, seq);

CREATE INDEX said_newest ON said (seq) WHERE newest = 1;

CREATE INDEX said_newest_agent ON said (agent_id) WHERE newest = 1;
