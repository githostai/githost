-- The access set, version 1 (an aspect of its own, after reach and role-givers, whose tables it fills
-- its rows from; MECHANISMS.md §2). An agent works where it's a collaborator, or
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
-- What an agent is given as it's made is its maker's, so its `giver_root` (role-givers) is the first agent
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

-- What's held today, carried over in one act with nobody as `by`: each agent keeps the role it had on
-- each repository here by the rule that ends (the lowest over it and the agents above it, each by its
-- direct role, membership, the base role, its teams, or an organization's agent's grant), written as
-- rows of its own, with the branch and path limits that held it there, its own and those of the agents
-- above it. The person at its chain's root still caps it on each request, so isn't counted. An agent
-- whose makers aren't known here, or whose grant can't be read, is given nothing: what it had was its
-- own role alone, which its makers or its grant may have held to less.

-- Each agent known here, the repositories its grant names where that's known (null: every one),
-- whether it's an organization's own, whose grant was its role, and whether what it had is `known`:
-- its chain runs to whoever isn't an agent, and at its home its grant has arrived and reads
-- (reach-grant.ts storedGrant).
CREATE TABLE access_set_agents (id INTEGER PRIMARY KEY, chain TEXT NOT NULL, names TEXT, own INTEGER NOT NULL,
  known INTEGER NOT NULL DEFAULT 0);
INSERT INTO access_set_agents (id, chain, names, own)
SELECT i.id,
  CASE WHEN json_valid(m.chain) AND json_type(m.chain) = 'array' THEN m.chain
    WHEN json_valid(a.chain) AND json_type(a.chain) = 'array' THEN a.chain ELSE '[]' END,
  CASE WHEN m.seen_at IS NOT NULL THEN m.repos
    WHEN json_type(g.limits, '$.repos') = 'array' THEN json_extract(g.limits, '$.repos') END,
  COALESCE(g.account_id IS NOT NULL AND a.kind = 'Bot' AND a.owner_id = t.tenant_id AND t.kind = 'Organization', 0)
FROM (SELECT account_id AS id FROM accounts WHERE kind = 'Bot'
  UNION SELECT account_id FROM access UNION SELECT account_id FROM members
  UNION SELECT account_id FROM team_members UNION SELECT account_id FROM (
    SELECT account_id FROM agent_grants UNION SELECT account_id FROM made_agents)) i
JOIN tenant t
LEFT JOIN accounts a ON a.account_id = i.id
LEFT JOIN agent_grants g ON g.account_id = i.id
LEFT JOIN made_agents m ON m.account_id = i.id
WHERE i.id >= 1073741824;
UPDATE access_set_agents SET known = 1
WHERE NOT EXISTS (SELECT 1 FROM json_each(chain) c WHERE c.type <> 'integer')
  AND EXISTS (SELECT 1 FROM json_each(chain) c WHERE c.value < 1073741824)
  AND NOT EXISTS (SELECT 1 FROM accounts a JOIN tenant t ON t.tenant_id = a.owner_id
    LEFT JOIN agent_grants g ON g.account_id = a.account_id
    WHERE a.account_id = access_set_agents.id AND a.kind = 'Bot' AND (g.account_id IS NULL
      OR g.limits IS NOT NULL AND NOT COALESCE(json_type(g.limits) = 'object'
        AND json_type(g.limits, '$.scopes') = 'object'
        AND NOT EXISTS (SELECT 1 FROM json_each(g.limits, '$.scopes') s WHERE s.value NOT IN ('read', 'write'))
        AND (json_type(g.limits, '$.repos') = 'array' OR json_extract(g.limits, '$.repos') = 'all')
        AND json_type(g.limits, '$.refs') IN ('null', 'array')
        AND json_type(g.limits, '$.paths') IN ('null', 'array')
        AND json_type(g.limits, '$.expiresAt') IN ('null', 'integer'), 0)));

-- Each agent (n 0), then the agents above it, its maker first; `last` is the one a person made.
CREATE TABLE access_set_links (id INTEGER NOT NULL, n INTEGER NOT NULL, link INTEGER NOT NULL,
  last INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (id, n)) WITHOUT ROWID;
INSERT INTO access_set_links (id, n, link) SELECT id, 0, id FROM access_set_agents;
INSERT INTO access_set_links (id, n, link)
SELECT s.id, c.key + 1, c.value FROM access_set_agents s JOIN json_each(s.chain) c
WHERE c.value >= 1073741824 AND NOT EXISTS (
  SELECT 1 FROM json_each(s.chain) p WHERE p.key < c.key AND p.value < 1073741824);
UPDATE access_set_links SET last = 1
WHERE n = (SELECT MAX(x.n) FROM access_set_links x WHERE x.id = access_set_links.id);

-- The repositories where an agent's role may differ from its role on the rest (0 stands for those).
-- `giver`: whose tree its role there comes from, as access.giver_root: its own, where it had none of
-- its own there (its role was its maker's) or had it from that tree.
CREATE TABLE access_set_roles (id INTEGER NOT NULL, repo_id INTEGER NOT NULL, rank INTEGER,
  giver INTEGER, PRIMARY KEY (id, repo_id)) WITHOUT ROWID;
INSERT INTO access_set_roles (id, repo_id) SELECT id, 0 FROM access_set_agents WHERE known = 1;
INSERT OR IGNORE INTO access_set_roles (id, repo_id)
SELECT x.id, x.repo_id FROM (
  SELECT l.id, a.repo_id FROM access_set_links l JOIN access a ON a.account_id = l.link
  UNION SELECT l.id, g.repo_id FROM access_set_links l
    JOIN team_members tm ON tm.account_id = l.link JOIN team_grants g ON g.team_id = tm.team_id
  UNION SELECT l.id, s.repo_id FROM access_set_links l JOIN shut_out s ON s.account_id = l.link
  UNION SELECT l.id, m.repo_id FROM access_set_links l JOIN agent_made_repos m ON m.agent_id = l.link
  UNION SELECT * FROM (
    SELECT s.id, j.value FROM access_set_agents s JOIN json_each(s.names) j
    UNION SELECT s.id, r.repo_id FROM access_set_agents s JOIN tenant t JOIN repos r ON r.owner_id <> t.tenant_id)
) x JOIN repos r ON r.repo_id = x.repo_id
WHERE x.id IN (SELECT id FROM access_set_agents WHERE known = 1);

-- An organization's own agent: its grant's role where the grant names the repository and it isn't kept
-- out (no grant: read, where the base role reads).
UPDATE access_set_roles SET rank = (
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM shut_out s WHERE s.repo_id = access_set_roles.repo_id AND s.account_id = g.account_id) THEN 0
    WHEN COALESCE((SELECT r.owner_id FROM repos r WHERE r.repo_id = access_set_roles.repo_id), t.tenant_id) <> t.tenant_id THEN 0
    WHEN g.limits IS NULL THEN EXISTS (SELECT 1 FROM base b WHERE b.id = 1 AND b.role IS NOT NULL)
    WHEN NOT (json_extract(g.limits, '$.repos') = 'all' OR EXISTS (
      SELECT 1 FROM json_each(g.limits, '$.repos') j WHERE j.value = access_set_roles.repo_id)) THEN 0
    WHEN json_extract(g.limits, '$.scopes.administration') = 'write' THEN 5
    WHEN EXISTS (SELECT 1 FROM json_each(g.limits, '$.scopes') s WHERE s.value = 'write') THEN 3
    ELSE 1 END
  FROM agent_grants g JOIN tenant t WHERE g.account_id = access_set_roles.id)
WHERE id IN (SELECT id FROM access_set_agents WHERE own = 1);

-- Then each agent's: the lowest over it and the agents above it. An organization's own has its grant's
-- role, just worked out, and its grant isn't held to another such agent's above it, but it is to a
-- person's agent that made it. Any other that an agent made needed no role of its
-- own (none lowers nothing: 6), and one kept out had none; an agent above limits nothing on a
-- repository an agent below it made.
UPDATE access_set_roles SET rank = (
  SELECT MIN(5, MIN(CASE
    WHEN l.n = 0 AND access_set_roles.rank IS NOT NULL THEN access_set_roles.rank
    WHEN l.n > 0 AND (EXISTS (SELECT 1 FROM access_set_agents o WHERE o.id = l.link AND o.own = 1)
      OR EXISTS (SELECT 1 FROM access_set_links b
        JOIN agent_made_repos m ON m.agent_id = b.link AND m.repo_id = access_set_roles.repo_id
        WHERE b.id = l.id AND b.n < l.n)) THEN 6
    WHEN l.last = 0 AND EXISTS (SELECT 1 FROM shut_out s
      WHERE s.repo_id = access_set_roles.repo_id AND s.account_id = l.link) THEN 0
    ELSE COALESCE(NULLIF(MAX(
      CASE WHEN (SELECT r.owner_id FROM repos r WHERE r.repo_id = access_set_roles.repo_id) = l.link THEN 5 ELSE 0 END,
      COALESCE((SELECT CASE a.role WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3 WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END FROM access a
        WHERE a.repo_id = access_set_roles.repo_id AND a.account_id = l.link), 0),
      CASE WHEN t.kind = 'Organization' AND COALESCE((SELECT r.owner_id FROM repos r
          WHERE r.repo_id = access_set_roles.repo_id), t.tenant_id) = t.tenant_id THEN MAX(
        COALESCE((SELECT CASE m.role WHEN 'owner' THEN 5 ELSE COALESCE((SELECT CASE b.role WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3 WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END
          FROM base b WHERE b.id = 1), 0) END FROM members m WHERE m.account_id = l.link), 0),
        COALESCE((SELECT MAX(CASE g.role WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3 WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END) FROM team_grants g
          JOIN team_members tm ON tm.team_id = g.team_id
          WHERE g.repo_id = access_set_roles.repo_id AND tm.account_id = l.link), 0)) ELSE 0 END
    ), 0), CASE WHEN l.last = 1 THEN 0 ELSE 6 END) END))
  FROM access_set_links l JOIN tenant t WHERE l.id = access_set_roles.id);

UPDATE access_set_roles SET giver = (SELECT a.giver_root FROM access a
  WHERE a.repo_id = access_set_roles.repo_id AND a.account_id = access_set_roles.id);
UPDATE access_set_roles SET giver = (SELECT l.link FROM access_set_links l
  WHERE l.id = access_set_roles.id AND l.last = 1)
WHERE EXISTS (SELECT 1 FROM access_set_links l WHERE l.id = access_set_roles.id AND l.n = 0 AND l.last = 0)
  AND NOT EXISTS (SELECT 1 FROM repos r WHERE r.repo_id = access_set_roles.repo_id AND r.owner_id = access_set_roles.id)
  AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = access_set_roles.repo_id AND a.account_id = access_set_roles.id
    AND (a.giver_root IS NULL OR a.giver_root NOT IN (SELECT l.link FROM access_set_links l WHERE l.id = a.account_id)))
  AND NOT EXISTS (SELECT 1 FROM tenant t JOIN members m ON m.account_id = access_set_roles.id
    JOIN base b ON b.id = 1 WHERE t.kind = 'Organization' AND b.role IS NOT NULL
      AND COALESCE((SELECT r.owner_id FROM repos r WHERE r.repo_id = access_set_roles.repo_id), t.tenant_id) = t.tenant_id)
  AND NOT EXISTS (SELECT 1 FROM tenant t JOIN team_members tm ON tm.account_id = access_set_roles.id
    JOIN team_grants g ON g.team_id = tm.team_id AND g.repo_id = access_set_roles.repo_id
    JOIN repos r ON r.repo_id = g.repo_id AND r.owner_id = t.tenant_id WHERE t.kind = 'Organization');
-- One with a standing of its own there (a member under a base role, or in a team) counted as itself.
UPDATE access_set_roles SET giver = NULL
WHERE giver IN (SELECT l.link FROM access_set_links l WHERE l.id = access_set_roles.id)
  AND (EXISTS (SELECT 1 FROM tenant t JOIN members m ON m.account_id = access_set_roles.id
    JOIN base b ON b.id = 1 WHERE t.kind = 'Organization' AND b.role IS NOT NULL
      AND COALESCE((SELECT r.owner_id FROM repos r WHERE r.repo_id = access_set_roles.repo_id), t.tenant_id) = t.tenant_id)
  OR EXISTS (SELECT 1 FROM tenant t JOIN team_members tm ON tm.account_id = access_set_roles.id
    JOIN team_grants g ON g.team_id = tm.team_id AND g.repo_id = access_set_roles.repo_id
    JOIN repos r ON r.repo_id = g.repo_id AND r.owner_id = t.tenant_id WHERE t.kind = 'Organization'));

-- A grant that names repositories reaches no other: no "all of" row, and no row beyond the ones it
-- holds itself.
DELETE FROM access_set_roles
WHERE EXISTS (SELECT 1 FROM access_set_agents s WHERE s.id = access_set_roles.id AND s.names IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM json_each(s.names) j WHERE j.value = access_set_roles.repo_id))
  AND NOT EXISTS (SELECT 1 FROM access a
    WHERE a.account_id = access_set_roles.id AND a.repo_id = access_set_roles.repo_id);

-- The branch and path limits that held it there: its own and each agent's above it, but for one that
-- had write from elsewhere (its organization's grant, the base role or a team), whose own didn't hold.
-- Where two differ, no one list says both, so it reads (`differ`).
CREATE TABLE access_set_limits (id INTEGER NOT NULL, repo_id INTEGER NOT NULL, refs TEXT, paths TEXT,
  differ INTEGER NOT NULL, PRIMARY KEY (id, repo_id)) WITHOUT ROWID;
INSERT INTO access_set_limits (id, repo_id, refs, paths, differ)
SELECT x.id, x.repo_id, MIN(a.refs), MIN(a.paths), COUNT(DISTINCT a.refs) > 1 OR COUNT(DISTINCT a.paths) > 1
FROM access_set_roles x
JOIN access_set_links l ON l.id = x.id
JOIN access a ON a.repo_id = x.repo_id AND a.account_id = l.link
JOIN repos r ON r.repo_id = x.repo_id
JOIN tenant t
WHERE (a.refs IS NOT NULL OR a.paths IS NOT NULL) AND r.owner_id <> l.link
  AND NOT (t.kind = 'Organization' AND r.owner_id = t.tenant_id AND CASE
    WHEN EXISTS (SELECT 1 FROM access_set_agents o WHERE o.id = l.link AND o.own = 1) THEN
      NOT EXISTS (SELECT 1 FROM shut_out s WHERE s.repo_id = x.repo_id AND s.account_id = l.link)
      AND EXISTS (SELECT 1 FROM agent_grants g WHERE g.account_id = l.link
        AND (json_extract(g.limits, '$.repos') = 'all' OR EXISTS (
          SELECT 1 FROM json_each(g.limits, '$.repos') j WHERE j.value = x.repo_id))
        AND EXISTS (SELECT 1 FROM json_each(g.limits, '$.scopes') s WHERE s.value = 'write'))
    ELSE EXISTS (SELECT 1 FROM members m LEFT JOIN base b ON b.id = 1
        WHERE m.account_id = l.link AND (m.role = 'owner' OR b.role IN ('write', 'maintain', 'admin')))
      OR EXISTS (SELECT 1 FROM team_members tm JOIN team_grants g ON g.team_id = tm.team_id
        WHERE tm.account_id = l.link AND g.repo_id = x.repo_id AND g.role IN ('write', 'maintain', 'admin'))
    END)
GROUP BY x.id, x.repo_id;
UPDATE access_set_roles SET rank = 1 WHERE rank >= 3 AND EXISTS (SELECT 1 FROM access_set_limits m
  WHERE m.id = access_set_roles.id AND m.repo_id = access_set_roles.repo_id AND m.differ = 1);
DELETE FROM access_set_limits WHERE differ = 1;

-- One whose makers or grant aren't known loses the rows it holds.
INSERT INTO access_set_roles (id, repo_id, rank)
SELECT a.account_id, a.repo_id, 0 FROM access a
JOIN access_set_agents s ON s.id = a.account_id AND s.known = 0;

-- What changes: an "all of" row at the role it has everywhere; a collaborator row where it has more or
-- less, or is held to branches or paths, which decides there alone; an exception (shut_out) where it has none.
CREATE TABLE access_set_moved (id INTEGER NOT NULL, repo_id INTEGER NOT NULL, rank INTEGER NOT NULL,
  everywhere INTEGER NOT NULL, giver INTEGER, all_giver INTEGER,
  PRIMARY KEY (id, repo_id)) WITHOUT ROWID;
INSERT INTO access_set_moved (id, repo_id, rank, everywhere, giver, all_giver)
SELECT x.id, x.repo_id, x.rank, COALESCE(e.rank, 0), x.giver, e.giver
FROM access_set_roles x LEFT JOIN access_set_roles e ON e.id = x.id AND e.repo_id = 0;

INSERT INTO audit_act (id, head, homes)
SELECT 1, json_object('v', 1, 'act', lower(hex(randomblob(16))), 'at', unixepoch('subsec') * 1000,
  'by', NULL, 'admin', json('false'), 'through', NULL,
  'from', json_object('act', NULL, 'why', 'access-set')), '[]'
WHERE EXISTS (SELECT 1 FROM access_set_moved);

INSERT INTO agent_all (account_id, giver_root, role, given_at)
SELECT id, giver, CASE rank WHEN 1 THEN 'read' WHEN 2 THEN 'triage' WHEN 3 THEN 'write' WHEN 4 THEN 'maintain' ELSE 'admin' END, 0
FROM access_set_moved WHERE repo_id = 0 AND rank > 0;
INSERT INTO access (repo_id, account_id, giver_root, role, given_at, refs, paths)
SELECT v.repo_id, v.id, v.giver, CASE v.rank WHEN 1 THEN 'read' WHEN 2 THEN 'triage' WHEN 3 THEN 'write' WHEN 4 THEN 'maintain' ELSE 'admin' END, 0,
  m.refs, m.paths
FROM access_set_moved v LEFT JOIN access_set_limits m ON m.id = v.id AND m.repo_id = v.repo_id
WHERE v.repo_id <> 0 AND v.rank > 0 AND (v.rank <> v.everywhere OR v.giver IS NOT v.all_giver
  OR (v.rank >= 3 AND m.id IS NOT NULL)
  OR EXISTS (SELECT 1 FROM access a WHERE a.account_id = v.id AND a.repo_id = v.repo_id))
ON CONFLICT (repo_id, account_id) DO UPDATE SET role = excluded.role, giver_root = excluded.giver_root,
  refs = excluded.refs, paths = excluded.paths;
DELETE FROM access WHERE EXISTS (SELECT 1 FROM access_set_moved v
  WHERE v.id = access.account_id AND v.repo_id = access.repo_id AND v.rank = 0);
INSERT OR IGNORE INTO shut_out (repo_id, account_id)
SELECT repo_id, id FROM access_set_moved WHERE repo_id <> 0 AND rank = 0 AND everywhere > 0;
DELETE FROM shut_out WHERE EXISTS (SELECT 1 FROM access_set_moved v
  WHERE v.id = shut_out.account_id AND v.repo_id = shut_out.repo_id AND v.rank > 0);

-- Each agent row's path, where this Tenant knows the agent's owner and chain (the directory's copy
-- of auth's tree): the rest are filled on the agent's next request here.
UPDATE access SET creator_path = (
  SELECT printf('%016x', a.owner_id) ||
    COALESCE((SELECT group_concat(printf('%016x', c.value), '') FROM (
      SELECT value FROM json_each(a.chain) WHERE type = 'integer' AND value >= 1073741824
      ORDER BY key DESC) c), '') ||
    printf('%016x', a.account_id)
  FROM accounts a
  WHERE a.account_id = access.account_id AND a.kind = 'Bot' AND a.owner_id IS NOT NULL
    AND json_valid(a.chain) AND json_type(a.chain) = 'array')
WHERE account_id >= 1073741824;
UPDATE agent_all SET creator_path = (
  SELECT printf('%016x', a.owner_id) ||
    COALESCE((SELECT group_concat(printf('%016x', c.value), '') FROM (
      SELECT value FROM json_each(a.chain) WHERE type = 'integer' AND value >= 1073741824
      ORDER BY key DESC) c), '') ||
    printf('%016x', a.account_id)
  FROM accounts a
  WHERE a.account_id = agent_all.account_id AND a.kind = 'Bot' AND a.owner_id IS NOT NULL
    AND json_valid(a.chain) AND json_type(a.chain) = 'array');

UPDATE tenant SET epoch = epoch + 1 WHERE EXISTS (SELECT 1 FROM access_set_moved);
DELETE FROM audit_act;
DROP TABLE access_set_moved;
DROP TABLE access_set_limits;
DROP TABLE access_set_roles;
DROP TABLE access_set_links;
DROP TABLE access_set_agents;
