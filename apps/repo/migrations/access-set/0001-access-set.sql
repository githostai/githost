-- The access set, version 1 (an aspect of its own, after reach, whose `access` it adds
-- to; docs/contributing/access.md). An agent works where it's a collaborator, or
-- through one "all of <owner>'s repositories" row at a role, and nowhere else: never through teams,
-- the base role, membership or the agents above it. Each agent's row carries its creator path
-- (@githost/lib/creator-path: owner, the agents above it root first, then itself), so taking a
-- repository from an agent takes it from every agent it made in the same act: one mark, "this
-- repository withdrawn below this path", which the rank reads from that moment, and a queued step
-- that deletes the subtree's rows a page at a time and then clears the mark.

-- An agent's collaborator row: its path (null for a person, or an agent's row whose path isn't known
-- yet: filled on its next request, which names its chain), and when it was given, which a mark made
-- later withdraws.
ALTER TABLE access ADD COLUMN creator_path TEXT;
ALTER TABLE access ADD COLUMN given_at INTEGER NOT NULL DEFAULT 0;
-- What an agent is given as it's made is its maker's, so its `giver_root` (in reach's `access`) is the first agent
-- of its own tree: it counts as its maker until someone outside gives it a role (RoleAnswer.countsAs).
-- A subtree's rows, one range in path order (the cascade's pages, by cursor).
CREATE INDEX access_below ON access (creator_path, repo_id) WHERE creator_path IS NOT NULL;

-- "All of <owner>'s repositories" at a role: one row, covering repositories made later.
CREATE TABLE agent_all (
  account_id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
  creator_path TEXT,
  given_at INTEGER NOT NULL,
  -- As access.giver_root.
  giver_root INTEGER
);
CREATE INDEX agent_all_below ON agent_all (creator_path) WHERE creator_path IS NOT NULL;

-- shut_out keeps its rows, and now means the repositories an agent's "all of" row doesn't reach
-- (reach-sql.ts agentRank); a collaborator row given lifts one, as before.

-- Withdrawal marks: `repo_id` 0 is every repository here (an "all of" row taken away); `role` null
-- withdraws it, else caps what a row given before `at` gives. Live only while its cascade runs:
-- `cause` is the act it follows from (the audit entries below carry it), and the cursor is the last
-- row the cascade looked at, in path order (`cursor_repo` -1: past the collaborator rows, on the
-- "all of" rows).
CREATE TABLE withdrawals (
  repo_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  at INTEGER NOT NULL,
  role TEXT CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
  cause TEXT,
  -- The agent at `path` held "all of" here: the repository is excepted from it, and from the "all
  -- of" rows below it (shut_out), not only taken off collaborator rows.
  excepts INTEGER NOT NULL DEFAULT 0 CHECK (excepts IN (0, 1)),
  cursor_path TEXT,
  cursor_repo INTEGER,
  -- Its time too: what's given back after one mark and then lowered is under the second alone.
  PRIMARY KEY (repo_id, path, at)
) WITHOUT ROWID;

CREATE TRIGGER audit_agent_all_ai AFTER INSERT ON agent_all BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'account',
    (SELECT tenant_id FROM tenant), NULL, json_object('role', new.role, 'all', json('true')));
END;
CREATE TRIGGER audit_agent_all_au AFTER UPDATE ON agent_all WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'account',
    (SELECT tenant_id FROM tenant), json_object('role', old.role, 'all', json('true')),
    json_object('role', new.role, 'all', json('true')));
END;
CREATE TRIGGER audit_agent_all_ad AFTER DELETE ON agent_all BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', old.account_id, 'account',
    (SELECT tenant_id FROM tenant), json_object('role', old.role, 'all', json('true')), NULL);
END;
