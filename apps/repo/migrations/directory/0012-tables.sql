-- The directory aspect: the Tenant's copies of its repositories and of the accounts it holds (its
-- own, and its agents'). Logins are display only, kept current by account/renamed.
CREATE TABLE repos (
  repo_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'internal')),
  -- GitHub's orders for repository lists: full_name, which within one owner is the lowercased name,
  -- and created. Each is a keyset on (key, repo_id) over its own index, so a page is a bounded read
  -- at any size and never an offset. created_at comes from repo/created's `at`.
  created_at INTEGER NOT NULL DEFAULT 0,
  name_lc TEXT GENERATED ALWAYS AS (lower(name)) VIRTUAL,
  -- The directory's repository facts (event-path.md, piece B), from Repo's repo/facts: what a listing
  -- shows beyond the name, and GitHub's `updated` and `pushed` orders. pushed_at is 0 until the first
  -- push (the entry answers null), so its keyset never compares a null.
  description TEXT,
  default_branch TEXT,
  parent_id INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0,
  pushed_at INTEGER NOT NULL DEFAULT 0,
  -- What a repository's row shows beyond its own facts, from Repo's repo/facts. The latest push to a
  -- ref that isn't a review ref (its ref and who made it, null before the first), how many refs it has
  -- but review refs, and how many pulls are open.
  last_push_ref TEXT,
  last_push_id INTEGER,
  refs INTEGER NOT NULL DEFAULT 0,
  open_pulls INTEGER NOT NULL DEFAULT 0,
  -- Whether each repository is archived, as repo/facts now carries it: the review lists that span
  -- repositories (readReviews) leave an archived one's issues and pull requests out by default.
  archived INTEGER NOT NULL DEFAULT 0,
  -- Whether each repository's default branch passes its checks, as its Repo last sent it (repo/checks,
  -- JSON: default-checks.ts). Null until the first: not known yet, which is not "no checks".
  checks TEXT,
  -- Whether everyone who can read a repository reads what agents say about it, as repo/facts carries it
  -- (Repo.Settings.publicStatuses): a status that names two repositories is shown in either only while
  -- the other is public with this on. Off everywhere until someone turns it on, so there's nothing to ask.
  public_statuses INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX repos_name ON repos (name);

CREATE INDEX repos_owner ON repos (owner_id, name);

CREATE INDEX repos_by_name ON repos (name_lc, repo_id);

CREATE INDEX repos_by_created ON repos (created_at, repo_id);

-- One owner's repositories (a person's Tenant also holds their agents').
CREATE INDEX repos_owner_by_name ON repos (owner_id, name_lc, repo_id);

CREATE INDEX repos_owner_by_created ON repos (owner_id, created_at, repo_id);

CREATE INDEX repos_by_updated ON repos (updated_at, repo_id);

CREATE INDEX repos_by_pushed ON repos (pushed_at, repo_id);

CREATE INDEX repos_owner_by_updated ON repos (owner_id, updated_at, repo_id);

CREATE INDEX repos_owner_by_pushed ON repos (owner_id, pushed_at, repo_id);

CREATE TRIGGER repo_counts_ai AFTER INSERT ON repos BEGIN
  INSERT INTO repo_counts (owner_id, total, public) VALUES (new.owner_id, 1, new.visibility = 'public')
    ON CONFLICT (owner_id) DO UPDATE SET total = total + 1, public = public + excluded.public;
END;

CREATE TRIGGER repo_counts_ad AFTER DELETE ON repos BEGIN
  UPDATE repo_counts SET total = total - 1, public = public - (old.visibility = 'public')
    WHERE owner_id = old.owner_id;
END;

CREATE TRIGGER repo_counts_au AFTER UPDATE OF owner_id, visibility ON repos
  WHEN old.owner_id <> new.owner_id OR old.visibility <> new.visibility BEGIN
  UPDATE repo_counts SET total = total - 1, public = public - (old.visibility = 'public')
    WHERE owner_id = old.owner_id;
  INSERT INTO repo_counts (owner_id, total, public) VALUES (new.owner_id, 1, new.visibility = 'public')
    ON CONFLICT (owner_id) DO UPDATE SET total = total + 1, public = public + excluded.public;
END;

CREATE TABLE accounts (
  account_id INTEGER PRIMARY KEY,
  login TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('User', 'Organization', 'Bot')),
  name TEXT NOT NULL,
  -- An agent's owner; null for a person or an organization.
  owner_id INTEGER,
  -- An agent's chain (Ingest's account/chain, from auth's tree): its creator first, up to its person,
  -- as a JSON array of ids. Null for a person or an organization, for an agent whose chain hasn't
  -- arrived, and for one that arrived unreadable: then only the agent and the home's owners read its
  -- pages, and its chain caps nothing it shows.
  chain TEXT,
  -- When an agent retired (account/retired); null for everyone else. Its row stays, for what it did
  -- and said. The lists of agents at work read ranges that leave the retired out, so a page costs
  -- what it holds however many an owner has retired.
  retired_at INTEGER,
  -- The newest thing each agent said (status.seq), 0 for one that hasn't: the lists of agents at work
  -- read whoever spoke last first, each page an index range.
  said_seq INTEGER NOT NULL DEFAULT 0,
  -- When an agent was revoked, until it's restored; null for everyone else. Its home is told a grant that
  -- allows nothing (account/grant), so it can't work or answer, and the lists of agents at work leave it
  -- out as they do the retired.
  revoked_at INTEGER
);

CREATE INDEX accounts_owner ON accounts (owner_id);

CREATE INDEX accounts_creator ON accounts (json_extract(chain, '$[0]'), said_seq, account_id)
  WHERE chain IS NOT NULL AND retired_at IS NULL AND revoked_at IS NULL;

CREATE INDEX accounts_working ON accounts (owner_id, said_seq, account_id)
  WHERE kind = 'Bot' AND retired_at IS NULL AND revoked_at IS NULL;

-- Each owner's repository counts as a list shows them (GitHub's count beside an org's or a person's
-- repositories), kept by triggers on the rows they count, so a page's count is one read of a row and
-- never a COUNT(*) over an owner's repositories. `public` is what anyone sees; `total` is every
-- repository the owner has listed here (a deleted one leaves the listing, so it leaves the count).
CREATE TABLE repo_counts (
  owner_id INTEGER PRIMARY KEY,
  total INTEGER NOT NULL,
  public INTEGER NOT NULL
);

-- Where asking repositories for their facts again stands: each is asked to send them again
-- (directory-archived-ops.ts), a page of repositories a message, past `after` by id; the row goes
-- when the last page is asked. A Tenant with no repositories yet has nothing to ask, and no row.
CREATE TABLE archived_backfill (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  after INTEGER NOT NULL
);
