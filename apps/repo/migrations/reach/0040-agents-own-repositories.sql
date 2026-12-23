-- What each repository an agent made here is to that agent (githost#883). The row is written as the repository's
-- place is held, and stays once the agent ends, so it always says who made it. `given` and `ended` only ever go
-- from 0 to 1.

-- The first agent of the maker's tree, the one a person made; null for one made before this was kept.
ALTER TABLE agent_made_repos ADD COLUMN root_id INTEGER;
-- When its place was held; null for one made before this was kept.
ALTER TABLE agent_made_repos ADD COLUMN at INTEGER;
-- 1 until the repository says it was made. One that never does goes when its place would.
ALTER TABLE agent_made_repos ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;
-- 1 once a person has given anybody a role there: no longer the agent's own. In an organization, and for one made
-- before this was kept, it never was.
ALTER TABLE agent_made_repos ADD COLUMN given INTEGER NOT NULL DEFAULT 1;
-- 1 once its maker was revoked or retired, which took the role that making it gave.
ALTER TABLE agent_made_repos ADD COLUMN ended INTEGER NOT NULL DEFAULT 0;
-- 1 once it was deleted, restored since or not: only a person restores one.
ALTER TABLE agent_made_repos ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;

-- Those a tree made in the last day.
CREATE INDEX agent_made_repos_by_root ON agent_made_repos (root_id, at);
-- Those still a tree's own, and those that haven't said they were made: few, however many were made and deleted.
CREATE INDEX agent_made_repos_own ON agent_made_repos (root_id) WHERE given = 0 AND deleted = 0;
CREATE INDEX agent_made_repos_pending ON agent_made_repos (at) WHERE pending = 1;
