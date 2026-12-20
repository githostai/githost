-- The reach aspect: the facts the one rule reads, and what writes them. This Tenant is their single
-- writer. A row exists only while its fact holds: removing a member removes their team
-- memberships, and removing a team its memberships and grants, in the same transaction, so the
-- rule reads no tombstones.
CREATE TABLE members (
  account_id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member'))
);

CREATE INDEX members_by_role ON members (role, account_id);

CREATE TRIGGER members_count_ai AFTER INSERT ON members BEGIN
  UPDATE reach_counts SET n = n + 1 WHERE name = new.role;
END;

CREATE TRIGGER members_count_ad AFTER DELETE ON members BEGIN
  UPDATE reach_counts SET n = n - 1 WHERE name = old.role;
END;

CREATE TRIGGER members_count_au AFTER UPDATE OF role ON members WHEN old.role <> new.role BEGIN
  UPDATE reach_counts SET n = n - 1 WHERE name = old.role;
  UPDATE reach_counts SET n = n + 1 WHERE name = new.role;
END;

CREATE TRIGGER logins_member_ai AFTER INSERT ON members BEGIN
  INSERT INTO logins (account_id, holds) VALUES (new.account_id, 1)
    ON CONFLICT (account_id) DO UPDATE SET holds = holds + 1;
END;

CREATE TRIGGER logins_member_ad AFTER DELETE ON members BEGIN
  UPDATE logins SET holds = holds - 1 WHERE account_id = old.account_id;
  DELETE FROM logins WHERE account_id = old.account_id AND holds <= 0;
END;

CREATE TRIGGER audit_members_ai AFTER INSERT ON members BEGIN
  INSERT INTO audit_entry VALUES ('member', 'account', new.account_id, 'organization',
    (SELECT tenant_id FROM tenant), NULL, json_object('role', new.role));
END;

CREATE TRIGGER audit_members_au AFTER UPDATE ON members WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry VALUES ('member', 'account', new.account_id, 'organization',
    (SELECT tenant_id FROM tenant), json_object('role', old.role), json_object('role', new.role));
END;

CREATE TRIGGER audit_members_ad AFTER DELETE ON members BEGIN
  INSERT INTO audit_entry VALUES ('member', 'account', old.account_id, 'organization',
    (SELECT tenant_id FROM tenant), json_object('role', old.role), NULL);
END;

CREATE TABLE base (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  role TEXT CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin'))
);

-- What every member may do in each repository.
CREATE TRIGGER audit_base_ai AFTER INSERT ON base WHEN new.role IS NOT NULL BEGIN
  INSERT INTO audit_entry SELECT 'base-role', 'everyone', tenant_id, 'organization', tenant_id, NULL,
    json_object('role', new.role) FROM tenant;
END;

CREATE TRIGGER audit_base_au AFTER UPDATE ON base WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry SELECT 'base-role', 'everyone', tenant_id, 'organization', tenant_id,
    CASE WHEN old.role IS NULL THEN NULL ELSE json_object('role', old.role) END,
    CASE WHEN new.role IS NULL THEN NULL ELSE json_object('role', new.role) END FROM tenant;
END;

CREATE TABLE teams (
  team_id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  -- What the org's lists answer in one bounded read. A team's member count is kept by triggers on
  -- team_members, so the count can never drift from the rows, and it's read with the team rather
  -- than counted per page. Members filtered by role page through their own index. Teams page by
  -- slug, which is unique and lowercase.
  members INTEGER NOT NULL DEFAULT 0
);

CREATE TRIGGER teams_count_ai AFTER INSERT ON teams BEGIN
  UPDATE reach_counts SET n = n + 1 WHERE name = 'teams';
END;

CREATE TRIGGER teams_count_ad AFTER DELETE ON teams BEGIN
  UPDATE reach_counts SET n = n - 1 WHERE name = 'teams';
END;

CREATE TRIGGER audit_names_teams_ai AFTER INSERT ON teams BEGIN
  INSERT INTO audit_name VALUES ('team', new.team_id, new.slug, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

CREATE TRIGGER audit_names_teams_au AFTER UPDATE OF slug ON teams BEGIN
  INSERT INTO audit_name VALUES ('team', new.team_id, new.slug, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

CREATE TABLE team_members (
  team_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  -- A team member's role on the team, GitHub's `member` or `maintainer`. A maintainer of a team adds
  -- and removes its members, sets their roles and renames it (reach-ops.ts,
  -- TenantAuth.requireTeamManager); deleting it and its repository grants stay the owners'.
  role TEXT NOT NULL DEFAULT 'member'
    CHECK (role IN ('member', 'maintainer')),
  PRIMARY KEY (team_id, account_id)
);

CREATE INDEX team_members_account ON team_members (account_id, team_id);

CREATE TRIGGER team_members_count_ai AFTER INSERT ON team_members BEGIN
  UPDATE teams SET members = members + 1 WHERE team_id = new.team_id;
END;

CREATE TRIGGER team_members_count_ad AFTER DELETE ON team_members BEGIN
  UPDATE teams SET members = members - 1 WHERE team_id = old.team_id;
END;

CREATE TRIGGER audit_team_members_ai AFTER INSERT ON team_members BEGIN
  INSERT INTO audit_entry VALUES ('team-member', 'account', new.account_id, 'team', new.team_id, NULL,
    CASE new.role WHEN 'member' THEN json_object('member', json('true'))
      ELSE json_object('member', json('true'), 'role', new.role) END);
END;

CREATE TRIGGER audit_team_members_ad AFTER DELETE ON team_members BEGIN
  INSERT INTO audit_entry VALUES ('team-member', 'account', old.account_id, 'team', old.team_id,
    CASE old.role WHEN 'member' THEN json_object('member', json('true'))
      ELSE json_object('member', json('true'), 'role', old.role) END, NULL);
END;

CREATE TRIGGER audit_team_members_au AFTER UPDATE ON team_members WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry VALUES ('team-member', 'account', new.account_id, 'team', new.team_id,
    json_object('member', json('true'), 'role', old.role),
    json_object('member', json('true'), 'role', new.role));
END;

CREATE TABLE team_grants (
  repo_id INTEGER NOT NULL,
  team_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
  PRIMARY KEY (repo_id, team_id)
);

CREATE INDEX team_grants_team ON team_grants (team_id);

CREATE TRIGGER audit_team_grants_ai AFTER INSERT ON team_grants BEGIN
  INSERT INTO audit_entry VALUES ('role', 'team', new.team_id, 'repository', new.repo_id, NULL,
    json_object('role', new.role));
END;

CREATE TRIGGER audit_team_grants_au AFTER UPDATE ON team_grants WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry VALUES ('role', 'team', new.team_id, 'repository', new.repo_id,
    json_object('role', old.role), json_object('role', new.role));
END;

CREATE TRIGGER audit_team_grants_ad AFTER DELETE ON team_grants BEGIN
  INSERT INTO audit_entry VALUES ('role', 'team', old.team_id, 'repository', old.repo_id,
    json_object('role', old.role), NULL);
END;

-- Direct grants. refs and paths (JSON arrays, null: every one) narrow writes where the account's
-- other sources give less than write.
CREATE TABLE access (
  repo_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
  refs TEXT,
  paths TEXT,
  -- Who gave an agent its role on a repository, where an agent did: the first agent of the giver's tree
  -- (the one a person made). Null: a person gave it, or nobody is named. An agent given its role from
  -- its own tree still counts as its maker in a required review (RoleAnswer.countsAs).
  giver_root INTEGER,
  PRIMARY KEY (repo_id, account_id)
);

CREATE INDEX access_account ON access (account_id, repo_id);

-- One account's direct grants, highest role first: a row's repositories above its standing read
-- this index's first rows rather than sorting all of the account's grants.
CREATE INDEX access_by_rank ON access (
  account_id,
  (CASE role WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3
    WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END) DESC,
  repo_id
);

CREATE TRIGGER logins_access_ai AFTER INSERT ON access BEGIN
  INSERT INTO logins (account_id, holds) VALUES (new.account_id, 1)
    ON CONFLICT (account_id) DO UPDATE SET holds = holds + 1;
END;

CREATE TRIGGER logins_access_ad AFTER DELETE ON access BEGIN
  UPDATE logins SET holds = holds - 1 WHERE account_id = old.account_id;
  DELETE FROM logins WHERE account_id = old.account_id AND holds <= 0;
END;

-- The audit log's entries for what this Tenant decides (@githost/lib/audit): written by these
-- triggers, so no change to who has access can be made without one. A change made with no act in
-- force (AuditSql.act) fails.
CREATE TRIGGER audit_access_ai AFTER INSERT ON access BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'repository', new.repo_id, NULL,
    json_object('role', new.role, 'refs', json(new.refs), 'paths', json(new.paths)));
END;

CREATE TRIGGER audit_access_au AFTER UPDATE ON access
WHEN old.role IS NOT new.role OR old.refs IS NOT new.refs OR old.paths IS NOT new.paths BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'repository', new.repo_id,
    json_object('role', old.role, 'refs', json(old.refs), 'paths', json(old.paths)),
    json_object('role', new.role, 'refs', json(new.refs), 'paths', json(new.paths)));
END;

CREATE TRIGGER audit_access_ad AFTER DELETE ON access BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', old.account_id, 'repository', old.repo_id,
    json_object('role', old.role, 'refs', json(old.refs), 'paths', json(old.paths)), NULL);
END;

CREATE TABLE invitations (
  invite_id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('org', 'repo')),
  repo_id INTEGER,
  invitee_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  invited_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  -- A repository invitation's narrowing, which the grant takes on accepting. JSON lists of patterns;
  -- null for every ref, every path, and for an org invitation.
  refs TEXT,
  paths TEXT
);

CREATE UNIQUE INDEX invitations_target ON invitations (invitee_id, kind, COALESCE(repo_id, 0));

-- An invitation, and its end. Accepting one gives the role or the membership in the same act.
CREATE TRIGGER audit_invitations_ai AFTER INSERT ON invitations BEGIN
  INSERT INTO audit_entry VALUES ('invitation', 'account', new.invitee_id,
    CASE new.kind WHEN 'org' THEN 'organization' ELSE 'repository' END,
    CASE new.kind WHEN 'org' THEN (SELECT tenant_id FROM tenant) ELSE new.repo_id END, NULL,
    json_object('role', new.role, 'refs', json(new.refs), 'paths', json(new.paths),
      'expiresAt', new.expires_at));
END;

CREATE TRIGGER audit_invitations_ad AFTER DELETE ON invitations BEGIN
  INSERT INTO audit_entry VALUES ('invitation', 'account', old.invitee_id,
    CASE old.kind WHEN 'org' THEN 'organization' ELSE 'repository' END,
    CASE old.kind WHEN 'org' THEN (SELECT tenant_id FROM tenant) ELSE old.repo_id END,
    json_object('role', old.role, 'refs', json(old.refs), 'paths', json(old.paths),
      'expiresAt', old.expires_at), NULL);
END;

-- An agent's grant, whole, as auth delivers it on the Account stream (account/grant;
-- system-design.md, claims): its version, and its limits as JSON, or NULL for an unrestricted
-- agent. Auth delivers every agent's grant at its construction, so an agent with no row here is
-- refused (fail closed).
CREATE TABLE agent_grants (
  account_id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL,
  limits TEXT,
  -- An agent's stop, delivered with its grant (account/grant): when, NULL while it isn't stopped, and
  -- the login of who stopped it last, kept once it begins again. Its seals carry their own; this is for
  -- what acts for it without one.
  stopped_at INTEGER,
  stopped_by TEXT,
  -- For the keys people save for agents (src/keys). `ended_at` is when this home last heard that the agent
  -- has no grant at all (revoked or retired): a key it was given before then isn't its again if it's
  -- restored. NULL: never.
  ended_at INTEGER,
  -- When an agent last began again after being stopped (or revoked, then restored), as this home heard
  -- it; NULL if it never was. What it set going before then stays off: a CI run it started earlier
  -- doesn't get its write access back.
  resumed_at INTEGER,
  -- When the agent was retired, as this home heard it, if it might still act until then; NULL if it
  -- wasn't retired, or was stopped or revoked first. The runs it set going before then finish.
  retired_at INTEGER,
  -- The grant as auth last sent it, beside `limits`, which adds what the agent made: so a repository
  -- that leaves this home, or an agent revoked or retired, drops only what was added, never what was
  -- given. NULL: the same as `limits` (an unrestricted agent, or a row from before this was kept).
  given TEXT
);

-- The org's totals its lists answer (owners, members, teams), kept by triggers on the rows they
-- count, so a page's total is one read of a row and never a COUNT(*) over the table. The rows are
-- seeded here, so the triggers only ever update them.
CREATE TABLE reach_counts (
  name TEXT PRIMARY KEY CHECK (name IN ('owner', 'member', 'teams')),
  n INTEGER NOT NULL
);

INSERT INTO reach_counts (name, n) VALUES ('owner', 0), ('member', 0), ('teams', 0);

-- The sweep's mark: when the next reach/logins step is due (NULL: none queued).
CREATE TABLE member_logins_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due_at INTEGER
);

INSERT INTO member_logins_state (id, due_at) VALUES (1, NULL);

-- People by login (GitHub's order for a repository's collaborators, as for an org's people): the
-- logins of members and of every account with a direct grant here, so a repository's people list
-- reads one index in login order. `holds` counts what keeps a row: a membership, and each direct
-- grant; the triggers add a row with the first and drop it with the last. member_logins_state
-- stays the fill's mark, which now fills every row here.
CREATE TABLE logins (
  account_id INTEGER PRIMARY KEY,
  login_lc TEXT,
  refreshed_at INTEGER NOT NULL DEFAULT 0,
  holds INTEGER NOT NULL
);

-- Ordered as the lists read them: a login not filled yet sorts first, by id.
CREATE INDEX logins_login ON logins (ifnull(login_lc, ''), account_id);

CREATE INDEX logins_refreshed ON logins (refreshed_at, account_id);

-- The homes of agents this Tenant holds no account row for (another owner's agents it grants): an
-- agent's home is its owner's Tenant, which the directory's id blocks say. Read once, when the agent
-- is first granted here, so its grants reach its home's views like anyone's. Ownership of an id
-- block never changes, so a row never goes stale.
CREATE TABLE agent_homes (
  account_id INTEGER PRIMARY KEY,
  home_id INTEGER NOT NULL
);

-- The last team id handed out, which only grows, so a team deleted and made again never takes
-- the old one's id. Reviews and code owners keep team ids, so a reused id would let the old
-- team's approvals count for the new one.
CREATE TABLE team_ids (
  k INTEGER PRIMARY KEY CHECK (k = 0),
  last INTEGER NOT NULL
);

INSERT INTO team_ids (k, last) VALUES (0, 0);

-- When each invitation was made, by what it invites to (a repository's id, or 0 for the org),
-- for the day's limit. A row older than a day is pruned as the next one is written, so the
-- table holds at most a day's invitations for each.
CREATE TABLE invitations_made (
  scope INTEGER NOT NULL,
  at INTEGER NOT NULL
);

CREATE INDEX invitations_made_by_scope ON invitations_made (scope, at);

-- An agent made by an agent acts with its maker's role here and needs no grant of its own
-- (reach-sql.ts, linkRank). made_agents is how this Tenant knows one between its requests, for the
-- lists that name it or rank it: its chain as account/chain says at its home, and elsewhere as its
-- last request here said (seen_at; null at its home). `anchor_id` is the nearest agent above it
-- that a person made, whose grants reach it. `repos` is its grant's repositories as last seen here,
-- a JSON list (null: every one); at its home agent_grants says it.
CREATE TABLE made_agents (
  account_id INTEGER PRIMARY KEY,
  anchor_id INTEGER NOT NULL,
  chain TEXT NOT NULL,
  repos TEXT,
  seen_at INTEGER
);

CREATE INDEX made_agents_anchor ON made_agents (anchor_id);

CREATE INDEX made_agents_seen ON made_agents (seen_at) WHERE seen_at IS NOT NULL;

-- The people order holds one for as long as it's kept here, as it does a grantee.
CREATE TRIGGER logins_made_ai AFTER INSERT ON made_agents BEGIN
  INSERT INTO logins (account_id, holds) VALUES (new.account_id, 1)
    ON CONFLICT (account_id) DO UPDATE SET holds = holds + 1;
END;

CREATE TRIGGER logins_made_ad AFTER DELETE ON made_agents BEGIN
  UPDATE logins SET holds = holds - 1 WHERE account_id = old.account_id;
  DELETE FROM logins WHERE account_id = old.account_id AND holds <= 0;
END;

-- How a repository's administrator keeps one out without touching its maker: DELETE /reach/access
-- writes it for any agent, and a grant takes it back. It counts only for an agent another agent
-- made; anyone else with no grant is out already.
CREATE TABLE shut_out (
  repo_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  PRIMARY KEY (repo_id, account_id)
);

CREATE INDEX shut_out_account ON shut_out (account_id, repo_id);

-- An agent kept out of a repository that its maker's role would let it into.
CREATE TRIGGER audit_shut_out_ai AFTER INSERT ON shut_out BEGIN
  INSERT INTO audit_entry VALUES ('shut-out', 'account', new.account_id, 'repository', new.repo_id,
    NULL, json_object('shutOut', json('true')));
END;

CREATE TRIGGER audit_shut_out_ad AFTER DELETE ON shut_out BEGIN
  INSERT INTO audit_entry VALUES ('shut-out', 'account', old.account_id, 'repository', old.repo_id,
    json_object('shutOut', json('true')), NULL);
END;

-- The repositories where a person has let the agent use a key, written before the use is. Which keys, and
-- whether it still may, are the repository's to say: a row here is never taken as a use, and stays when
-- the use goes, so it can be too many and never too few.
CREATE TABLE agent_keys (
  agent_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  PRIMARY KEY (agent_id, repo_id)
) WITHOUT ROWID;

-- The repositories here each agent homed here made, or that an agent it started made (ReachOps.made):
-- one whose grant says it makes repositories reaches each besides the repositories its grant names,
-- so each is added to its grant's list as it's made, and again whenever auth sends the grant anew.
CREATE TABLE agent_made_repos (
  agent_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  PRIMARY KEY (agent_id, repo_id)
) WITHOUT ROWID;

CREATE TRIGGER logins_account_ai AFTER INSERT ON accounts WHEN new.kind <> 'Organization' BEGIN
  INSERT INTO logins (account_id, login_lc, holds) VALUES (new.account_id, lower(new.login), 1)
    ON CONFLICT (account_id) DO UPDATE SET holds = holds + 1, login_lc = excluded.login_lc;
END;

CREATE TRIGGER logins_account_au AFTER UPDATE OF login ON accounts
  WHEN new.kind <> 'Organization' BEGIN
  UPDATE logins SET login_lc = lower(new.login) WHERE account_id = new.account_id;
END;

CREATE TRIGGER logins_account_ad AFTER DELETE ON accounts WHEN old.kind <> 'Organization' BEGIN
  UPDATE logins SET holds = holds - 1 WHERE account_id = old.account_id;
  DELETE FROM logins WHERE account_id = old.account_id AND holds <= 0;
END;

-- Names, as the rows here hear of them.
CREATE TRIGGER audit_names_accounts_ai AFTER INSERT ON accounts BEGIN
  INSERT INTO audit_name VALUES ('account', new.account_id, new.login, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

CREATE TRIGGER audit_names_accounts_au AFTER UPDATE OF login ON accounts BEGIN
  INSERT INTO audit_name VALUES ('account', new.account_id, new.login, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

CREATE TRIGGER audit_names_repos_ai AFTER INSERT ON repos BEGIN
  INSERT INTO audit_name VALUES ('repository', new.repo_id, new.name, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

CREATE TRIGGER audit_names_repos_au AFTER UPDATE OF name ON repos BEGIN
  INSERT INTO audit_name VALUES ('repository', new.repo_id, new.name, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
