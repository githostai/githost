-- The reviews aspect: the Tenant's repositories' issues and pull requests, as ingest writes them
-- (review/upsert, review/removed), for review pages.
CREATE TABLE reviews (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull')),
  state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
  title TEXT NOT NULL,
  author_id INTEGER NOT NULL,
  involved TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  -- The reviews aspect: what a review list shows beyond the title and state, as the Repo held it at
  -- the entry's last event (comments, and a pull request's own state as JSON), and an index for a
  -- list of only issues or only pull requests.
  comments INTEGER NOT NULL DEFAULT 0,
  pull TEXT,
  -- Since when a pull request has waited on whoever it waits on: set when an entry's waitingOn
  -- differs from the one held (waiting_key), kept otherwise, so a review list can put the longest
  -- waiting first.
  waiting_key TEXT,
  waiting_since INTEGER NOT NULL DEFAULT 0,
  -- An entry's dates, for search's created:, closed: and merged: and for what a result shows.
  created_at INTEGER NOT NULL DEFAULT 0,
  closed_at INTEGER,
  merged_at INTEGER,
  -- Sub-issues and issue types, for search's parent-issue: and type:. An entry's parent is its
  -- parent's number in the same repository (a sub-issue is in its parent's), and its type the
  -- organization's issue type id: the Tenant's own issue_types names it, so a rename is one row.
  parent INTEGER,
  type_id INTEGER,
  PRIMARY KEY (repo_id, number)
);

CREATE INDEX reviews_updated ON reviews (updated_at);

CREATE INDEX reviews_kind_updated ON reviews (kind, updated_at);

CREATE INDEX reviews_waiting ON reviews (waiting_since, repo_id, number) WHERE kind = 'pull' AND state = 'open';

CREATE INDEX reviews_parent ON reviews (repo_id, parent) WHERE parent IS NOT NULL;

CREATE INDEX reviews_type ON reviews (type_id) WHERE type_id IS NOT NULL;

-- An author's open pull requests, newest first: what an agent may be waiting on at a turn's end
-- (src/tenant/waiting/).
CREATE INDEX reviews_author_open ON reviews (author_id, updated_at)
  WHERE kind = 'pull' AND state = 'open';

CREATE VIRTUAL TABLE reviews_fts USING fts5(title, text, tokenize = 'unicode61 remove_diacritics 2');

-- The FTS index's pages at 64000 bytes (architect's rule 1): a write rewrites few, large pages
-- instead of many small ones, so each change costs fewer rows.
INSERT INTO reviews_fts (reviews_fts, rank) VALUES ('pgsz', 64000);

-- Each reviewer's latest verdict on a pull request, keyed by (pull, reviewer), so a reader's own is
-- always found however many reviewed. A review/upsert carries the verdicts that changed most
-- recently; each keeps the revision it was given at, and the pull's entry keeps its current one,
-- so whether a verdict is current is read, never stored stale.
CREATE TABLE review_verdicts (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('approved', 'changes_requested', 'dismissed')),
  revision INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number, account_id)
) WITHOUT ROWID;

-- Who an issue or pull request involves, by role, for search's qualifiers (assignee:,
-- review-requested:, mentions:, commenter:, involves:, no:assignee) as indexed lookups. `roles` is a
-- bitmask: 1 assigned, 2 asked to review (an account; a team request isn't one), 4 mentioned,
-- 8 commented. Each upsert replaces the first two (the entry's whole lists, at most the Repo's caps);
-- the last two only grow, each event adding its own (its mentions, at most 50, and a comment's
-- author), so a long thread's every commenter and mention is held, never capped. A row goes when
-- its roles reach 0, or with its entry.
CREATE TABLE review_people (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  roles INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number, account_id)
) WITHOUT ROWID;

CREATE INDEX review_people_account ON review_people (account_id, repo_id, number);

-- Labels, for search's label: and no:label and for what a list shows of each entry. A repository's
-- labels are held once each (repo/label, one event per label created, edited, deleted or
-- restored), and an entry holds only their ids: a rename or recolor is one row, however many
-- entries carry it. A deleted label stays, `deleted` set, with every entry it was on, as the
-- Repo keeps it, so a restore is one row again. `name_lc` is the name as search matches it.
CREATE TABLE repo_labels (
  repo_id INTEGER NOT NULL,
  label_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  color TEXT NOT NULL,
  deleted INTEGER NOT NULL,
  PRIMARY KEY (repo_id, label_id)
) WITHOUT ROWID;

CREATE INDEX repo_labels_name ON repo_labels (name_lc, repo_id);

-- An entry's labels: its live ones replaced at each upsert, at most the Repo's 100.
CREATE TABLE review_labels (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  label_id INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number, label_id)
) WITHOUT ROWID;

CREATE INDEX review_labels_label ON review_labels (repo_id, label_id, number);

-- A pull's merge queue entry, while it has one. Its place is the entries of its repository's base
-- ahead of it by seq, counted at read (at most the Repo's 100 a queue), so one leaving changes no
-- other row. Replaced at each upsert, and gone when the upsert has none.
CREATE TABLE review_queue (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  base TEXT NOT NULL,
  seq INTEGER NOT NULL,
  state TEXT NOT NULL,
  enqueued_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number)
) WITHOUT ROWID;

CREATE INDEX review_queue_place ON review_queue (repo_id, base, seq);
