-- The views aspect (org-views-design.md, fed views piece 2). At a home: the Tenants each of its
-- accounts reads (`sources`, with the role signature and epoch the merge's page cache keys on), and
-- how far each sender's items are applied. At a sender: its outbox to each home, and the cursor.
CREATE TABLE sources (
  account_id INTEGER NOT NULL,
  source_id INTEGER NOT NULL,
  -- The account's role in the source org as the latest `source` item said; null for a direct grant
  -- only (an outside collaborator).
  role TEXT CHECK (role IS NULL OR role IN ('owner', 'member')),
  -- What the source answered last (null: nothing yet, so a read asks it).
  sig TEXT,
  epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, source_id)
);

CREATE TABLE views_in (
  from_tenant INTEGER PRIMARY KEY,
  applied INTEGER NOT NULL
);

CREATE TABLE views_cursor (
  home INTEGER PRIMARY KEY,
  last_seq INTEGER NOT NULL
);

-- Received invitations (a home's view of the invitations its accounts hold elsewhere): each
-- inviting Tenant tells the invitee's home, through the same outbox as sources (`invited`,
-- `uninvited`), so an invitee can list what it has received and accept at the Tenant that made it.
-- An invitation replaces one for the same target at the same Tenant (the sender's own rule).
CREATE TABLE received_invitations (
  account_id INTEGER NOT NULL,
  tenant_id INTEGER NOT NULL,
  invite_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('org', 'repo')),
  repo_id INTEGER,
  role TEXT NOT NULL,
  invited_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  -- A received repository invitation's limits, as the inviting Tenant sent them: JSON lists of ref
  -- and path patterns, null for every one (and always null for an org invitation).
  refs TEXT,
  paths TEXT,
  PRIMARY KEY (account_id, tenant_id, invite_id)
);

CREATE UNIQUE INDEX received_invitations_target
  ON received_invitations (account_id, tenant_id, kind, COALESCE(repo_id, 0));

CREATE INDEX received_invitations_created ON received_invitations (account_id, created_at, tenant_id, invite_id);

-- A home's copy of the direct grants its accounts hold at other Tenants (views items `granted` and
-- `ungranted`, in each sender's outbox order): the repository and the role as granted there. What
-- the agent pages list as an agent's repositories outside its home, read with no call. The role is
-- the grant's, before the cap the agent's chain may put on it at that Tenant.
CREATE TABLE received_grants (
  account_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  tenant_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
  -- Whether a received grant's repository is public at its Tenant, as the `granted` item last said:
  -- the home lists a person's public grants elsewhere to anyone signed in, and the rest only to the
  -- person and their agents (it doesn't know who else reads a private one). The sender re-sends
  -- `granted` when the repository's visibility changes, so the flag follows it.
  public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1)),
  PRIMARY KEY (account_id, repo_id)
);

CREATE INDEX received_grants_tenant ON received_grants (account_id, tenant_id);

CREATE TRIGGER agent_reach_received_ai AFTER INSERT ON received_grants WHEN new.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;

CREATE TRIGGER agent_reach_received_ad AFTER DELETE ON received_grants WHEN old.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (old.account_id);
END;

-- The home's agents whose repository count may have changed, for the directory's copy (agent_reach,
-- the site administrators' list): marked by triggers on every row the count reads (a grant here,
-- directly or through a team, and one received from another Tenant), so no write path can forget,
-- and cleared by views/agent-reach once the count is written. Only agents' ids (2^40 and above) are
-- marked; the writer drops any that isn't this home's own. `queued` says a write is on the queue.
CREATE TABLE agent_reach_marks (
  account_id INTEGER PRIMARY KEY
);

CREATE TABLE agent_reach_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  queued INTEGER NOT NULL DEFAULT 0
);

INSERT INTO agent_reach_state (id, queued) VALUES (1, 0);

-- An agent's activity, at its home (the agent pages' activity tab): every event an agent homed here
-- acted in, at any Tenant. This Tenant's own events are copied at ingest; another Tenant's arrive
-- as views items (`acted`), in its outbox order. Each is the feed row as its Tenant keeps it, under
-- (tenant, seq). Kept as long as a feed keeps its events (90 days, retention/prune), then pruned one
-- account at a time (views-sql.ts pruneActed). The table is its key, in the order an agent's activity
-- is read (newest by at, tenant_id, seq). An event's `at` never changes, so a resend meets the same key.
CREATE TABLE actor_feed (
  account_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  tenant_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  subject_kind TEXT,
  subject_id TEXT,
  title TEXT,
  PRIMARY KEY (account_id, at, tenant_id, seq)
) WITHOUT ROWID;

-- An agent's activity by kind (GET /views/activity?kinds=): each kind asked reads its own range of
-- this index, newest first, so a filtered page reads at most a page per kind, however rare the
-- kinds are among what the agent did.
CREATE INDEX actor_feed_kind ON actor_feed (account_id, kind, at, tenant_id, seq);

-- When an agent last acted in one repository: one seek of this index for each agent a page counts
-- as working there (the status aspect's GET /statuses/latest?repoId=).
CREATE INDEX actor_feed_repo ON actor_feed (account_id, repo_id, at);

-- An agent's activity keeps the words of what it posted on one row too: found by the repository
-- and the comment or review, whichever Tenant sent it. The terms are POSTED_SQL's, word for
-- word.
CREATE INDEX actor_feed_posted ON actor_feed (account_id, repo_id, subject_kind, subject_id)
  WHERE kind IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted');

-- The outbox to each home, one row an item, deleted once it's acked: what's here is what's left to
-- send. The table is its key.
CREATE TABLE views_out (
  home INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  item TEXT NOT NULL,
  PRIMARY KEY (home, seq)
) WITHOUT ROWID;

-- An agent made by an agent reaches what the agent above it does, so its count is marked when how
-- it was made changes, when its grant does, and when it's shut out or let back in. The writer
-- marks those below an agent whose own grants changed (agent-reach-ops.ts). Not INSERT OR IGNORE:
-- the conflict rule of the statement that fires a trigger replaces the trigger's own, so when an
-- upsert updates, a mark already there would fail the write.
CREATE TRIGGER agent_reach_made_ai AFTER INSERT ON made_agents BEGIN
  INSERT INTO agent_reach_marks (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;

CREATE TRIGGER agent_reach_made_au AFTER UPDATE OF anchor_id ON made_agents BEGIN
  INSERT INTO agent_reach_marks (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;

CREATE TRIGGER agent_reach_made_ad AFTER DELETE ON made_agents BEGIN
  INSERT INTO agent_reach_marks (account_id) SELECT old.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = old.account_id);
END;

CREATE TRIGGER agent_reach_grant_au AFTER UPDATE OF limits ON agent_grants BEGIN
  INSERT INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = new.account_id
    AND NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;

CREATE TRIGGER agent_reach_shut_out_ai AFTER INSERT ON shut_out BEGIN
  INSERT INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = new.account_id
    AND NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;

CREATE TRIGGER agent_reach_shut_out_ad AFTER DELETE ON shut_out BEGIN
  INSERT INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = old.account_id
    AND NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = old.account_id);
END;

CREATE TRIGGER agent_reach_access_ai AFTER INSERT ON access WHEN new.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;

CREATE TRIGGER agent_reach_access_ad AFTER DELETE ON access WHEN old.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (old.account_id);
END;

CREATE TRIGGER agent_reach_members_ai AFTER INSERT ON team_members WHEN new.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;

CREATE TRIGGER agent_reach_members_ad AFTER DELETE ON team_members WHEN old.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (old.account_id);
END;

CREATE TRIGGER agent_reach_team_grants_ai AFTER INSERT ON team_grants BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id)
    SELECT account_id FROM team_members WHERE team_id = new.team_id AND account_id >= 1073741824;
END;

CREATE TRIGGER agent_reach_team_grants_ad AFTER DELETE ON team_grants BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id)
    SELECT account_id FROM team_members WHERE team_id = old.team_id AND account_id >= 1073741824;
END;
