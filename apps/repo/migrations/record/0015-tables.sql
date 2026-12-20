-- The record aspect (record-sql.ts): a derived index of the repository's Markdown record, rebuilt
-- from git whenever it's lost, plus the little state it keeps (history, comment ids). Issue files'
-- numbers live in issue_numbers (kind 'file'), the repository's one sequence.

-- The pass's bookkeeping: gen, the index's tip and places, a rebuild's cursor, the armed compute.
CREATE TABLE record_meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- One row: the summary the last pass computed (JSON), and the ref generation it was computed for.
CREATE TABLE record_summary (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  githost INTEGER NOT NULL,
  body TEXT NOT NULL,
  gen INTEGER NOT NULL,
  computed_at INTEGER NOT NULL
);

-- Projects (at most 500), replaced whole by each pass: the project's facts, its status document and
-- its activity (at most 20 commits), as JSON.
CREATE TABLE record_projects (
  path TEXT PRIMARY KEY,
  parent TEXT,
  last_at INTEGER,
  body TEXT NOT NULL,
  doc TEXT,
  activity TEXT NOT NULL
);

CREATE INDEX record_projects_parent ON record_projects (parent, last_at DESC);

-- Index files: issues, comments, readmes, schemas and decisions, by path. `added_sha` is the
-- commit that added the file and `changed_sha` the newest that changed it: a file is edited when
-- they differ, whatever their times say (git's are whole seconds).
CREATE TABLE record_files (
  path TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  issue TEXT,
  title TEXT NOT NULL,
  front TEXT NOT NULL,
  state TEXT,
  body TEXT NOT NULL,
  body_truncated INTEGER NOT NULL,
  branch TEXT,
  diverged INTEGER NOT NULL DEFAULT 0,
  oid TEXT,
  added_sha TEXT,
  added_at INTEGER,
  added_by TEXT,
  changed_sha TEXT,
  changed_at INTEGER,
  changed_by TEXT,
  built_from TEXT NOT NULL,
  -- An issue file's parent: its `parent:` front key resolved, like a Markdown link from the file, to
  -- a path from the root; null without one. Indexed so a file's children are read by its path, and a
  -- subtree walked level by level, without scanning every issue.
  parent TEXT,
  -- A parent named from the repository's top as well as like a link: a `parent:` value is
  -- resolved from the file first and, when no issue is there, as the same path from the top.
  -- `parent` stays the one in use, which children and subtrees key on; a value that resolves two
  -- ways keeps both candidates, settled after every pass and noted write
  -- (RecordSql.settleParents), so a parent that appears or goes later moves the child with it.
  -- `parent_written` is the value as written, which a parent in neither place is shown as.
  parent_written TEXT,
  parent_rel TEXT,
  parent_top TEXT,
  -- Which values an issue file's last indexed change touched, for watches: a change to the board's
  -- order key alone (a reorder), or to no value (front matter reformatted), rings no one. A JSON list
  -- of front-matter keys, with "#title" and "#body" for the title and the text; NULL when there's
  -- nothing to compare with (a new file, a rebuild's row), which is never quiet. An unchanged file
  -- keeps its value: the change it describes is still its last.
  changed_keys TEXT
);

CREATE INDEX record_files_project ON record_files (kind, project, path);

CREATE INDEX record_files_issue ON record_files (issue, added_at, path) WHERE issue IS NOT NULL;

-- The issue files changed last, read in order (similar issues' scan), without sorting them all.
CREATE INDEX record_files_changed ON record_files (kind, changed_at, path);

-- A project's issue files, a range of paths under it (the board's read, which forces this index).
CREATE INDEX record_files_kind_path ON record_files (kind, path);

CREATE INDEX record_files_parent ON record_files (parent, path) WHERE parent IS NOT NULL;

CREATE INDEX record_files_parent_top ON record_files (parent_top) WHERE parent_top IS NOT NULL;

-- Issue and comment files on the default branch the record has no adding commit for: a rebuild's
-- walk is bounded, so in a long history it misses the oldest. Each pass seeks a few of them in all of
-- history (record-ops applyFound), in path order from where the last left off.
CREATE INDEX record_files_unfound ON record_files (path)
WHERE added_at IS NULL AND kind IN ('issue', 'comment') AND branch IS NULL;

-- A rebuild's pages land here, and replace record_files whole on its last page.
CREATE TABLE record_files_next (
  path TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  issue TEXT,
  title TEXT NOT NULL,
  front TEXT NOT NULL,
  state TEXT,
  body TEXT NOT NULL,
  body_truncated INTEGER NOT NULL,
  branch TEXT,
  diverged INTEGER NOT NULL DEFAULT 0,
  oid TEXT,
  added_sha TEXT,
  added_at INTEGER,
  added_by TEXT,
  changed_sha TEXT,
  changed_at INTEGER,
  changed_by TEXT,
  built_from TEXT NOT NULL,
  parent TEXT,
  parent_written TEXT,
  parent_rel TEXT,
  parent_top TEXT,
  changed_keys TEXT
);

-- An issue file's history: the commits that changed its state, assignees, labels, rank or body, or
-- its comments; the last 50 per file. Not derived: a rebuild doesn't recover it.
CREATE TABLE record_history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  sha TEXT NOT NULL,
  at INTEGER NOT NULL,
  author TEXT NOT NULL,
  changed TEXT NOT NULL,
  body INTEGER NOT NULL,
  comments TEXT NOT NULL,
  created INTEGER NOT NULL,
  UNIQUE (subject, sha)
);

CREATE INDEX record_history_subject ON record_history (subject, seq DESC);

-- Comment files' ids, from 1,500,000,000 up (far above the database's), kept while the path lives.
CREATE TABLE record_comment_ids (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  -- A comment file githost wrote: how each agent it mentions hears it, as judged at submit
  -- (issues-reach.ts), JSON {"<account id>": "now" | "send"}; null for none, or one pushed with git.
  reach TEXT
);

-- Files githost committed itself and put in the index at once (read-your-writes), before the record
-- pass reads the commit: what each row was before (null: no row), so the pass's diff tells whom the
-- change names as if the row had waited for it. Cleared as the pass applies each path.
CREATE TABLE record_noted (
  path TEXT PRIMARY KEY,
  was TEXT
);

-- Issue files a push moved: a diff pass that deletes one issue file and adds another with the same
-- title and body records the move, so a link to the old path can say where it went
-- (ParentRef.movedTo) and an issue can say which children still name its old path (Children.stale).
-- Recorded as the pass applies the moving commit, never found by scanning history.
CREATE TABLE record_renames (
  old_path TEXT PRIMARY KEY,
  new_path TEXT NOT NULL,
  sha TEXT NOT NULL,
  at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX record_renames_new ON record_renames (new_path, old_path);

-- Who assigned each assignee of an issue file: the pusher of the commit that added the name
-- (provenance's commit_pushes), else that commit's author. Kept as a diff pass applies the commit, so
-- a close or reopen can tell whoever gave the assignee the work (record-ops tellsOf). A rebuild
-- knows no commit per name and writes none; an assignee without a row falls back to the filer.
CREATE TABLE record_assigned (
  path TEXT NOT NULL,
  assignee TEXT NOT NULL,
  assigned_by INTEGER NOT NULL,
  -- Their act (acts); 0 for a commit's author line, which anyone can write.
  act INTEGER NOT NULL,
  PRIMARY KEY (path, assignee)
) WITHOUT ROWID;

-- The agents whose commits a pass has read, each with when one last did. An issue file may name an
-- agent bare ("scout"), and whose agent that is comes from who has worked here; a project's own
-- authors are its last few commits', so one person's run of changes would forget it. Never pruned: an
-- agent that worked here did. For display only, as record-people.ts says of every commit's author.
CREATE TABLE record_workers (
  account_id INTEGER PRIMARY KEY,
  seen_at INTEGER NOT NULL
);

CREATE INDEX record_workers_seen ON record_workers (seen_at, account_id);
