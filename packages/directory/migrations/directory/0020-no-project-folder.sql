-- This database's tables as they stood at a017f5318, made in one step: files 0001–0020 folded into one
-- (githost/githost#377). It keeps the last file's name, so a database that ran those files runs nothing,
-- and the schema guard (packages/directory/src/d1.ts `write`) looks for this name. The next change is
-- the next number, in a file of its own.

-- The directory (program projects/platform/notebooks/design/directory.md): names to ids and back,
-- tenants, redirects and owned agents' id blocks. Every table has one writer: accounts' tables
-- auth's accounts-d1, repositories' tables repo's repos-d1. Nothing here is authority: access is
-- the Domains', from claims and their own rows. No BEGIN/COMMIT (D1 runs a file as one batch).

-- The storage epoch (apps/gateway's epoch.ts): 'ids', written into an empty directory only, so a
-- directory from an older epoch is refused, not upgraded in place (instances cross by restore).
CREATE TABLE instance_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);

-- People and organizations (owned agents live in their owner's Account DO). Ids from
-- AUTOINCREMENT, never reused, under 2^40; owned agents' blocks start there.
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id < 1099511627776),
  login TEXT NOT NULL,
  login_lc TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('User', 'Organization')),
  created_at INTEGER NOT NULL,
  creator_id INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  retired_at INTEGER,
  login_v INTEGER NOT NULL DEFAULT 0
, join_key TEXT, site_admin INTEGER NOT NULL DEFAULT 0);

-- An account's old login, while it still redirects; a create at that login ends it.
CREATE TABLE owner_redirects (
  login_lc TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL,
  at INTEGER NOT NULL
);

-- Which tenant (a root account's id) each account and repository belongs to.
CREATE TABLE tenants (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('person', 'org')),
  hint TEXT,
  replicas INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE account_tenants (id INTEGER PRIMARY KEY, tenant INTEGER NOT NULL);

-- Owned agents' ids: block b holds 2^40 + b·1024 .. + 1023, taken by the owner's Account DO.
CREATE TABLE id_blocks (
  b INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL
);

-- Repositories: by owner id and lower-cased name. pending until the Repo DO is set up, deleting
-- until it's gone; the sweep settles what a create or delete left past 5 minutes. deleted: in its
-- restore window (repo's), its name held and hidden from every read but its owner's deleted list;
-- not the sweep's, since repo's own purge ends it (releaseRepo).
CREATE TABLE repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id < 1099511627776),
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'deleting', 'deleted')),
  at INTEGER NOT NULL
, deleted_by INTEGER, wiki_of INTEGER);

-- A repository's old name, while it still redirects; a create at that name ends it.
CREATE TABLE repo_redirects (
  owner_id INTEGER NOT NULL,
  name_lc TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, name_lc)
);

CREATE TABLE repo_tenants (id INTEGER PRIMARY KEY, tenant INTEGER NOT NULL);

-- A batch's preconditions (src/d1.ts `refuse`): inserting a reason fails its named CHECK, which
-- rolls the whole batch back and names why. Nothing is ever stored here.
CREATE TABLE refusals (
  reason TEXT NOT NULL,
  CONSTRAINT refused_upgrading CHECK (reason != 'upgrading'),
  CONSTRAINT refused_claimed CHECK (reason != 'claimed'),
  CONSTRAINT refused_admission CHECK (reason != 'admission'),
  CONSTRAINT refused_stale CHECK (reason != 'stale')
);

-- How many ready repositories each account owns: the count a site administrator's list shows
-- beside every account (its home's). Kept by triggers on repos, its only writer's table, one row's
-- change at a time, so a page of accounts reads its counts in the same bounded query, never one
-- count per account. A pending, deleting or deleted (restore window) repository isn't counted.
CREATE TABLE repo_counts (
  owner_id INTEGER PRIMARY KEY,
  n INTEGER NOT NULL
);

-- GitHub's Projects (program projects/design/idb-projects/PROJECTS-V2.md): each Project lives in its
-- own ProjectDomain, `p<id>`, which is the one writer of these rows. An index, never authority: the
-- Project decides who may read or change it. A number is its owner's, from 1, never reused.
CREATE TABLE projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id < 1099511627776),
  owner_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  title_lc TEXT NOT NULL,
  public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1)),
  closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
, short_description TEXT, readme TEXT, items INTEGER NOT NULL DEFAULT 0, fields INTEGER NOT NULL DEFAULT 0, template INTEGER NOT NULL DEFAULT 0 CHECK (template IN (0, 1)));

-- The numbers once used, so a deleted Project's number is never given again.
CREATE TABLE project_numbers (
  owner_id INTEGER PRIMARY KEY,
  last INTEGER NOT NULL
);

-- The repositories a Project is linked to (GitHub's linkProjectV2ToRepository).
CREATE TABLE project_links (
  project_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, project_id)
);

-- Owned agents' names, for display (program design/directory.md, "Agents' names"): derived, never
-- authority. The owner's Account object holds its agents and decides their names; auth copies each
-- here in the same flow, at create, rename and retire, so a front names a page of ids in one batch
-- instead of one call per owner. Retired agents keep their row: history still names them. No
-- uniqueness here: the owner's object decides it, and a copy must never refuse what it accepted.
CREATE TABLE "agents" (
  id INTEGER PRIMARY KEY CHECK (id >= 1073741824),
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  retired_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  mark_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER,
  maker_id INTEGER,
  placeholder INTEGER NOT NULL DEFAULT 0 CHECK (placeholder IN (0, 1))
);

-- How many repositories an owned agent reaches, as its home Tenant last counted them: here and at
-- other Tenants, directly or through a team. The site administrators' list of agents shows it, as
-- main's did (account_reach), joining it to auth's agents by id. Repo's table (one writer per
-- table): the agent's home writes it from its queue (repo's views agent-reach) after a change to
-- the agent's grants; an agent with no row hasn't been counted yet.
CREATE TABLE "agent_reach" (
  id INTEGER PRIMARY KEY CHECK (id >= 1073741824),
  owner_id INTEGER NOT NULL,
  repos INTEGER NOT NULL
);

-- Each organization's owners, a copy of its Tenant's member rows, so which organizations nobody can
-- run is one query: those whose owners' accounts are all revoked. The Tenant writes them (src/org-owners.ts)
-- and stays the authority on who owns what.
CREATE TABLE org_owners (
  account_id INTEGER NOT NULL,
  org_id INTEGER NOT NULL,
  PRIMARY KEY (account_id, org_id)
) WITHOUT ROWID;

-- When each organization's owners were last told, by its Tenant's clock. NULL: not yet, so what's
-- said of it would be a guess; the partial index keeps those few, and none once all have told. The
-- built-in organization (1) is the instance's own, with nobody to run it, so it isn't asked after.
CREATE TABLE org_owners_told (org_id INTEGER PRIMARY KEY, at INTEGER);

-- How many Projects each owner has, and how many of them are closed, public, and public and closed:
-- the counts an owner's list shows beside its page (project-reads.ts listedProjects), so a page with
-- no title search reads one row for them, however many Projects the owner has. Kept by triggers on
-- projects, one row's change at a time, as repo_counts is for repositories.
CREATE TABLE project_counts (
  owner_id INTEGER PRIMARY KEY,
  n INTEGER NOT NULL,
  closed INTEGER NOT NULL,
  public INTEGER NOT NULL,
  public_closed INTEGER NOT NULL
);

CREATE INDEX accounts_creator ON accounts (creator_id) WHERE creator_id IS NOT NULL;

CREATE INDEX owner_redirects_account ON owner_redirects (account_id);

CREATE INDEX id_blocks_owner ON id_blocks (owner_id);

CREATE UNIQUE INDEX repos_owner_name ON repos (owner_id, name_lc);

CREATE INDEX repos_unsettled ON repos (state, at) WHERE state IN ('pending', 'deleting');

-- An owner's deleted repositories, newest first (deletedRepos).
CREATE INDEX repos_deleted ON repos (owner_id, at DESC, id DESC) WHERE state = 'deleted';

CREATE INDEX repo_redirects_repo ON repo_redirects (repo_id);

CREATE INDEX repo_tenants_tenant ON repo_tenants (tenant);

CREATE UNIQUE INDEX accounts_join_key ON accounts (join_key) WHERE join_key IS NOT NULL;

CREATE INDEX accounts_site_admins ON accounts (login_lc) WHERE site_admin = 1;

CREATE UNIQUE INDEX projects_owner_number ON projects (owner_id, number);

CREATE INDEX project_links_project ON project_links (project_id);

CREATE UNIQUE INDEX repos_wiki_of ON repos (wiki_of) WHERE wiki_of IS NOT NULL;

CREATE INDEX agents_owner_name ON agents (owner_id, name_lc);

CREATE INDEX org_owners_org ON org_owners (org_id, account_id);

CREATE INDEX org_owners_untold ON org_owners_told (org_id) WHERE at IS NULL;

-- An owner's Projects in each order a list pages them by (project-reads.ts listedProjects): updated,
-- created and title, each with the row's id after it (every index ends in it), so a page seeks from the
-- cursor and reads only itself. Without them, each page read and sorted every Project the owner has.
CREATE INDEX projects_owner_updated ON projects (owner_id, updated_at);

CREATE INDEX projects_owner_created ON projects (owner_id, created_at);

CREATE INDEX projects_owner_title ON projects (owner_id, title_lc);

-- Who an agent made, and down from there: what a revoke of a person stops (org-owners.ts
-- agentsBelow), read before it's done. Without this each step down reads every agent there is.
CREATE INDEX agents_maker ON agents (maker_id) WHERE maker_id IS NOT NULL;

-- What a new database starts with (before the triggers, which would otherwise add to it).
INSERT INTO instance_meta (k, v) VALUES ('storage_epoch', 'ids');
INSERT INTO accounts (id, login, login_lc, type, created_at, creator_id, revoked, retired_at, login_v, join_key, site_admin) VALUES (1, 'acceptance', 'acceptance', 'Organization', 0, NULL, 0, NULL, 0, NULL, 0);
INSERT INTO tenants (id, kind, hint, replicas) VALUES (1, 'org', NULL, 0);
INSERT INTO account_tenants (id, tenant) VALUES (1, 1);

CREATE TRIGGER repo_counts_insert AFTER INSERT ON repos
  WHEN NEW.state = 'ready' AND NEW.wiki_of IS NULL
BEGIN
  INSERT INTO repo_counts (owner_id, n) VALUES (NEW.owner_id, 1)
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER repo_counts_delete AFTER DELETE ON repos
  WHEN OLD.state = 'ready' AND OLD.wiki_of IS NULL
BEGIN
  UPDATE repo_counts SET n = n - 1 WHERE owner_id = OLD.owner_id;
END;

CREATE TRIGGER repo_counts_update AFTER UPDATE OF state, owner_id ON repos
  WHEN NEW.wiki_of IS NULL AND ((OLD.state = 'ready') OR (NEW.state = 'ready'))
BEGIN
  UPDATE repo_counts SET n = n - 1 WHERE owner_id = OLD.owner_id AND OLD.state = 'ready';
  INSERT INTO repo_counts (owner_id, n)
    SELECT NEW.owner_id, 1 WHERE NEW.state = 'ready'
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1;
END;

-- An organization made at an id whose row is still here (its account deleted and made again) starts
-- untold too, rather than failing the insert.
CREATE TRIGGER accounts_org_untold AFTER INSERT ON accounts WHEN new.type = 'Organization' BEGIN INSERT OR REPLACE INTO org_owners_told (org_id, at) VALUES (new.id, NULL); END;

CREATE TRIGGER project_counts_insert AFTER INSERT ON projects
BEGIN
  INSERT INTO project_counts (owner_id, n, closed, public, public_closed)
    VALUES (NEW.owner_id, 1, NEW.closed, NEW.public, NEW.public * NEW.closed)
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1, closed = closed + NEW.closed,
      public = public + NEW.public, public_closed = public_closed + NEW.public * NEW.closed;
END;

CREATE TRIGGER project_counts_delete AFTER DELETE ON projects
BEGIN
  UPDATE project_counts SET n = n - 1, closed = closed - OLD.closed, public = public - OLD.public,
    public_closed = public_closed - OLD.public * OLD.closed
    WHERE owner_id = OLD.owner_id;
END;

-- Closing, reopening, making public or private, or moving to another owner: out of the old row's
-- counts, into the new one's.
CREATE TRIGGER project_counts_update AFTER UPDATE OF closed, public, owner_id ON projects
  WHEN OLD.closed != NEW.closed OR OLD.public != NEW.public OR OLD.owner_id != NEW.owner_id
BEGIN
  UPDATE project_counts SET n = n - 1, closed = closed - OLD.closed, public = public - OLD.public,
    public_closed = public_closed - OLD.public * OLD.closed
    WHERE owner_id = OLD.owner_id;
  INSERT INTO project_counts (owner_id, n, closed, public, public_closed)
    VALUES (NEW.owner_id, 1, NEW.closed, NEW.public, NEW.public * NEW.closed)
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1, closed = closed + NEW.closed,
      public = public + NEW.public, public_closed = public_closed + NEW.public * NEW.closed;
END;
