-- A key an agent asked for, at the agent's home, while nobody has answered (githost#757): `ask` is the ask's whole id
-- (`r12.3`, `a5.3`), `account_id` the first person told who answers for the agent, null
-- when none was, which the agent may read; `repo_id` the repository asked, null for a key of
-- whoever the agent belongs to. The key's own object keeps the ask, and says here when it's over.
CREATE TABLE key_asked (
  agent_id INTEGER NOT NULL,
  ask TEXT NOT NULL,
  account_id INTEGER,
  repo_id INTEGER,
  at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, ask)
) WITHOUT ROWID;
CREATE INDEX key_asked_at ON key_asked (at);
