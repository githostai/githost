-- This database's tables as they stood at a017f5318, made in one step: files 0001–0004 folded into one
-- (githost/githost#377). It keeps the last file's name, so a database that ran those files runs nothing,
-- and the schema guard (packages/directory/src/d1.ts `write`) looks for this name. The next change is
-- the next number, in a file of its own.

-- The newest facts of each public repository, by state_v (facts) and vis_seq (visibility): a
-- late or repeated write can't move a row back.
CREATE TABLE repo_facts (
  id INTEGER PRIMARY KEY,
  tenant INTEGER NOT NULL,
  owner_lc TEXT NOT NULL,
  name TEXT NOT NULL,
  full_name TEXT NOT NULL,
  description TEXT,
  default_branch TEXT,
  pushed_at INTEGER,
  created_at INTEGER NOT NULL,
  state_v INTEGER NOT NULL DEFAULT 0,
  vis_seq INTEGER NOT NULL DEFAULT 0,
  public INTEGER NOT NULL CHECK (public IN (0, 1))
, name_tokens INTEGER NOT NULL DEFAULT 0, description_tokens INTEGER NOT NULL DEFAULT 0, entry TEXT);

-- The administrators' recency walk: the newest push, else the creation.
CREATE TABLE repo_recency (id INTEGER PRIMARY KEY, at INTEGER NOT NULL);

-- The schema guard (src/d1.ts `write`): its insert fails this named CHECK while D1 is behind the
-- code's migrations, rolling the batch back. Nothing is ever stored here.
CREATE TABLE refusals (
  reason TEXT NOT NULL,
  CONSTRAINT refused_upgrading CHECK (reason != 'upgrading')
);

-- How many repositories each account reaches, per tenant, for the administrators' agents view.
CREATE TABLE account_reach (
  id INTEGER PRIMARY KEY,
  tenant INTEGER NOT NULL,
  repos INTEGER NOT NULL,
  at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE repos_fts USING fts5(name, description, content='public_repos', content_rowid='id', tokenize='unicode61 remove_diacritics 2');

-- Each term's document frequency over public repositories: one indexed lookup a term.
CREATE VIRTUAL TABLE repos_fts_v USING fts5vocab(repos_fts, 'row');

-- The store's public corpus, one row: how many documents, and how many tokens each column holds.
CREATE TABLE fts_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  docs INTEGER NOT NULL,
  name_tokens INTEGER NOT NULL,
  description_tokens INTEGER NOT NULL
);

-- Each term's document frequency a column, for a search narrowed to one (`in:name`,
-- `in:description`): FTS5 counts a column-filtered phrase's hits in that column only, so search's
-- root needs the same count to score as one index would (src/rank.ts).
CREATE VIRTUAL TABLE repos_fts_c USING fts5vocab(repos_fts, 'col');

CREATE VIEW public_repos AS SELECT id, name, description FROM repo_facts WHERE public = 1;

CREATE INDEX repo_facts_tenant ON repo_facts (tenant);

CREATE INDEX repo_recency_at ON repo_recency (at, id);

-- What a new database starts with (before the triggers, which would otherwise add to it).
INSERT INTO fts_stats (id, docs, name_tokens, description_tokens) VALUES (1, 0, 0, 0);

CREATE TRIGGER repo_recency_ai AFTER INSERT ON repo_facts BEGIN INSERT OR REPLACE INTO repo_recency (id, at) VALUES (new.id, coalesce(new.pushed_at, new.created_at)); END;

CREATE TRIGGER repo_recency_au AFTER UPDATE OF pushed_at ON repo_facts BEGIN INSERT OR REPLACE INTO repo_recency (id, at) VALUES (new.id, coalesce(new.pushed_at, new.created_at)); END;

CREATE TRIGGER repo_recency_ad AFTER DELETE ON repo_facts BEGIN DELETE FROM repo_recency WHERE id = old.id; END;

CREATE TRIGGER repo_facts_ai AFTER INSERT ON repo_facts WHEN new.public = 1 BEGIN INSERT INTO repos_fts (rowid, name, description) VALUES (new.id, new.name, new.description); END;

CREATE TRIGGER repo_facts_ad AFTER DELETE ON repo_facts WHEN old.public = 1 BEGIN INSERT INTO repos_fts (repos_fts, rowid, name, description) VALUES ('delete', old.id, old.name, old.description); END;

CREATE TRIGGER repo_facts_au AFTER UPDATE OF name, description, public ON repo_facts WHEN old.public = 1 OR new.public = 1 BEGIN INSERT INTO repos_fts (repos_fts, rowid, name, description) SELECT 'delete', old.id, old.name, old.description WHERE old.public = 1; INSERT INTO repos_fts (rowid, name, description) SELECT new.id, new.name, new.description WHERE new.public = 1; END;

CREATE TRIGGER fts_stats_ai AFTER INSERT ON repo_facts WHEN new.public = 1 BEGIN UPDATE fts_stats SET docs = docs + 1, name_tokens = name_tokens + new.name_tokens, description_tokens = description_tokens + new.description_tokens WHERE id = 1; END;

CREATE TRIGGER fts_stats_ad AFTER DELETE ON repo_facts WHEN old.public = 1 BEGIN UPDATE fts_stats SET docs = docs - 1, name_tokens = name_tokens - old.name_tokens, description_tokens = description_tokens - old.description_tokens WHERE id = 1; END;

CREATE TRIGGER fts_stats_au AFTER UPDATE OF public, name_tokens, description_tokens ON repo_facts WHEN old.public = 1 OR new.public = 1 BEGIN UPDATE fts_stats SET docs = docs - old.public + new.public, name_tokens = name_tokens - old.public * old.name_tokens + new.public * new.name_tokens, description_tokens = description_tokens - old.public * old.description_tokens + new.public * new.description_tokens WHERE id = 1; END;
