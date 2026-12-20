-- The issues aspect. Principals are account ids, never logins; a pull request's issue part is a
-- row here with is_pull = 1.
--
-- One number sequence for issues, pull requests and issue files: issue_numbers. This aspect owns
-- it, and pulls and conversations take their numbers from IssuesSql.allocateNumber.
CREATE TABLE issue_numbers (
  number INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull', 'file')),
  -- An issue file's path while it holds the number (conversations), else NULL.
  path TEXT UNIQUE,
  at INTEGER NOT NULL
);

CREATE TABLE issues (
  number INTEGER PRIMARY KEY REFERENCES issue_numbers (number),
  is_pull INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  author_relation TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  state_reason TEXT,
  locked INTEGER NOT NULL DEFAULT 0,
  lock_reason TEXT,
  milestone INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  closed_by_id INTEGER,
  closed_by_owner_id INTEGER,
  -- A pull request's merge time, kept on its issue part so issue reads carry it.
  merged_at INTEGER,
  -- Bumped by every write to the issue, its labels, assignees or comments: the ETag's source.
  version INTEGER NOT NULL DEFAULT 1,
  -- A numbered issue's place on the repository's board, kept here as the rest of a numbered issue is, like
  -- GitHub Projects' Status field; an issue file keeps its own in its front matter. board_state: the column
  -- it was moved to, null for none (an open issue then stands in the board's first open column, a closed one
  -- in its closed column); a close or reopen clears it, so the card follows. board_rank: its order in the
  -- column, a number as written, as a file's rank is.
  board_state TEXT,
  board_rank TEXT,
  -- Sub-issues, GitHub's: an issue's parent, and its place among its parent's sub-issues. parent:
  -- the parent's number in this repository, null for none (a pull request is never one, nor has
  -- one). sub_position: its order among its siblings, 1 first, renumbered on each move (a parent has
  -- at most Issues.MAX_SUB_ISSUES, so that's bounded).
  parent INTEGER,
  sub_position INTEGER,
  -- Issue types, GitHub's: the organization's (its Tenant's issue-types aspect) that an issue
  -- carries, by id; null for none. A pull request carries none.
  type_id INTEGER,
  -- An issue's comment and sub-issue counts, kept on its row as GitHub reports them (comments;
  -- sub_issues_summary's total and completed), so a read of the row counts nothing. They're set in the
  -- update a comment or sub-issue change already makes (issues-sql.ts update, setParent).
  comments INTEGER NOT NULL DEFAULT 0,
  sub_total INTEGER NOT NULL DEFAULT 0,
  sub_closed INTEGER NOT NULL DEFAULT 0,
  -- The program a person wrote or acted through: their personal token's name as it was then, shown as
  -- "mona via agent-programs" (githost#112). Null for what they did themselves, and for an agent's.
  author_via TEXT,
  -- The app id performed_via_github_app gives that program, the token's own random one (lib's
  -- viaAppOf); null where author_via / actor_via is.
  author_via_app INTEGER,
  -- GitHub's issue_dependencies_summary, kept on the row so a list's read counts nothing: the open
  -- issues that block it and all that do, and the open issues it blocks and all it does.
  blocked_by_open INTEGER NOT NULL DEFAULT 0,
  blocked_by_total INTEGER NOT NULL DEFAULT 0,
  blocking_open INTEGER NOT NULL DEFAULT 0,
  blocking_total INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX issues_state ON issues (state, number);

CREATE INDEX issues_updated ON issues (updated_at);

CREATE INDEX issues_author ON issues (author_id, number);

CREATE INDEX issues_milestone ON issues (milestone) WHERE milestone IS NOT NULL;

CREATE INDEX issues_parent ON issues (parent, sub_position) WHERE parent IS NOT NULL;

CREATE INDEX issues_type ON issues (type_id) WHERE type_id IS NOT NULL;

CREATE TRIGGER open_pulls_ai AFTER INSERT ON issues WHEN new.is_pull = 1 AND new.state = 'open' BEGIN
  UPDATE open_pulls SET count = count + 1 WHERE one = 1;
END;

CREATE TRIGGER open_pulls_au AFTER UPDATE OF state ON issues
  WHEN new.is_pull = 1 AND old.state <> new.state BEGIN
  UPDATE open_pulls SET count = count + (CASE WHEN new.state = 'open' THEN 1 ELSE -1 END) WHERE one = 1;
END;

CREATE TRIGGER issue_state_counts_ai AFTER INSERT ON issues BEGIN
  UPDATE issue_state_counts SET open = open + (new.state = 'open'), closed = closed + (new.state = 'closed')
  WHERE is_pull = (new.is_pull != 0);
END;

CREATE TRIGGER issue_state_counts_ad AFTER DELETE ON issues BEGIN
  UPDATE issue_state_counts SET open = open - (old.state = 'open'), closed = closed - (old.state = 'closed')
  WHERE is_pull = (old.is_pull != 0);
END;

CREATE TRIGGER issue_state_counts_au AFTER UPDATE OF state, is_pull ON issues
  WHEN old.state IS NOT new.state OR (old.is_pull != 0) IS NOT (new.is_pull != 0) BEGIN
  UPDATE issue_state_counts SET open = open - (old.state = 'open'), closed = closed - (old.state = 'closed')
  WHERE is_pull = (old.is_pull != 0);
  UPDATE issue_state_counts SET open = open + (new.state = 'open'), closed = closed + (new.state = 'closed')
  WHERE is_pull = (new.is_pull != 0);
END;

-- Labels. A deleted label is a tombstone: issue_labels keep it, reads skip it, a restore clears
-- deleted_at, and the aspect's alarm purges it after the restore window.
CREATE TABLE labels (
  label_id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE,
  color TEXT NOT NULL DEFAULT 'ededed',
  description TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE UNIQUE INDEX labels_live_name ON labels (name) WHERE deleted_at IS NULL;

CREATE INDEX labels_deleted ON labels (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE issue_labels (
  number INTEGER NOT NULL,
  label_id INTEGER NOT NULL,
  PRIMARY KEY (number, label_id)
) WITHOUT ROWID;

CREATE INDEX issue_labels_label ON issue_labels (label_id, number);

-- Milestones. Deleted ones are tombstones too: issues keep the number, reads skip it.
CREATE TABLE milestones (
  number INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  due_on INTEGER,
  creator_id INTEGER NOT NULL,
  creator_owner_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  deleted_at INTEGER
);

CREATE UNIQUE INDEX milestones_live_title ON milestones (title) WHERE deleted_at IS NULL;

CREATE INDEX milestones_deleted ON milestones (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE issue_assignees (
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  -- The act that assigned them (acts): a hook starts only an agent a writer assigned.
  act INTEGER NOT NULL,
  -- Who assigned each assignee, and what they were here as they did it: a mod whose matcher says
  -- start: {assignee} starts only an agent a writer assigned (program project/hooks
  -- notebooks/api-as-author.md §6). Kept as of the assignment, as commit_pushes keeps a push's.
  assigned_by INTEGER,
  PRIMARY KEY (number, account_id)
) WITHOUT ROWID;

CREATE INDEX issue_assignees_account ON issue_assignees (account_id, number);

-- Everyone an issue ever mentioned, for the `mentioned` filter and involvement.
CREATE TABLE issue_mentions (
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  PRIMARY KEY (number, account_id)
) WITHOUT ROWID;

CREATE INDEX issue_mentions_account ON issue_mentions (account_id, number);

-- Comments on an issue or a pull request's conversation. A pull request's diff comments are the
-- pulls aspect's (their own id space, as on GitHub). A deleted comment is a tombstone.
CREATE TABLE issue_comments (
  comment_id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  author_relation TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  deleted_at INTEGER,
  deleted_by INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  -- A comment's reach: how each agent it mentions hears it, as judged at submit (issues-reach.ts):
  -- JSON {"<account id>": "now" | "send"}, or null when none was chosen.
  reach TEXT,
  author_via TEXT,
  author_via_app INTEGER
);

CREATE INDEX issue_comments_number ON issue_comments (number, comment_id);

CREATE INDEX issue_comments_deleted ON issue_comments (deleted_at) WHERE deleted_at IS NOT NULL;

-- An issue's timeline in time order, as two index ranges: the window's head and tail are each a
-- short walk from one end (IssuesSql.selectTimelineWindow), never a sort of every comment and event
-- on the issue.
CREATE INDEX issue_comments_timeline ON issue_comments (number, created_at, comment_id) WHERE deleted_at IS NULL;

-- Reactions on an issue, an issue comment, or (the pulls aspect's) a review comment.
CREATE TABLE reactions (
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('issue', 'issue-comment', 'review-comment')),
  subject_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (subject_kind, subject_id, account_id, content)
) WITHOUT ROWID;

-- A subject's reactions in the order they were left, as an index range: a page of them is a walk
-- from its cursor (IssuesSql.selectReactions), never a sort of every reaction on the subject.
CREATE INDEX reactions_at ON reactions (subject_kind, subject_id, at, account_id, content);

CREATE TRIGGER reaction_counts_ai AFTER INSERT ON reactions BEGIN
  INSERT INTO reaction_counts (subject_kind, subject_id, content, n)
    VALUES (new.subject_kind, new.subject_id, new.content, 1)
    ON CONFLICT (subject_kind, subject_id, content) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER reaction_counts_ad AFTER DELETE ON reactions BEGIN
  UPDATE reaction_counts SET n = n - 1
    WHERE subject_kind = old.subject_kind AND subject_id = old.subject_id AND content = old.content;
  DELETE FROM reaction_counts
    WHERE subject_kind = old.subject_kind AND subject_id = old.subject_id AND content = old.content AND n <= 0;
END;

-- The timeline: what happened to an issue or pull request, in order.
CREATE TABLE issue_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER NOT NULL,
  event TEXT NOT NULL,
  actor_id INTEGER,
  actor_owner_id INTEGER,
  at INTEGER NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  actor_via TEXT,
  actor_via_app INTEGER
);

CREATE INDEX issue_events_number ON issue_events (number, event_id);

CREATE INDEX issue_events_timeline ON issue_events (number, at, event_id);

-- A commit's close, found by its issue and commit (closedByCommit) without reading every event.
CREATE INDEX issue_events_closed_by ON issue_events (number, json_extract(data, '$.commitOid'))
  WHERE event = 'closed';

-- A target's cross-references by source (issues-xref.ts): hasCrossReference seeks here instead of
-- reading every event of a busy issue. Its expressions match the query's exactly.
CREATE INDEX issue_events_xref ON issue_events (
  number,
  json_extract(data, '$.sourceRepoId'),
  json_extract(data, '$.sourceNumber')
) WHERE event = 'cross-referenced';

-- A commit's mention of an issue, found by its issue and commit (referencedByCommit) without
-- reading every event: a page of commits can be read again. Its expression matches the query's.
CREATE INDEX issue_events_referenced ON issue_events (number, json_extract(data, '$.commitOid'))
  WHERE event = 'referenced';

-- The issues a pull request named, found by the source: when it merges or closes, what each issue it
-- named says of it changes (project-items-sql.ts issuesNamedBy repeats these expressions exactly).
-- issue_events_xref finds a target's sources; this finds a source's targets.
CREATE INDEX issue_events_xref_source ON issue_events (
  json_extract(data, '$.sourceRepoId'),
  json_extract(data, '$.sourceNumber')
) WHERE event = 'cross-referenced';

-- Prior versions, restorable for RESTORE_WINDOW_DAYS (@githost/lib/versions). thing_id is one
-- field family: issue/<n>/title, issue/<n>/labels, comment/<id>, label/<id>, milestone/<n>, …
CREATE TABLE issues_versions (
  thing_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  prior TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  actor INTEGER,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  kept_until INTEGER NOT NULL,
  PRIMARY KEY (thing_id, version)
) WITHOUT ROWID;

CREATE INDEX issues_versions_kept ON issues_versions (kept_until);

-- The retention sweep's mark (queue.ts's convention). A cause (a kept version, a tombstone) sets
-- `due` and enqueues issues/sweep only when the mark goes from unset to set; the receiver runs one
-- bounded page and sets the mark to its next due time, or clears it.
CREATE TABLE issues_sweep (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  due INTEGER
);

INSERT INTO issues_sweep (one, due) VALUES (1, NULL);

-- "Closes #n" (issues-closing.ts): a range of the default branch to read for closing keywords, as
-- one pusher moved it (`new` widened while it waits, unstarted and the newest), walked a page at a
-- time from its frontier.
CREATE TABLE issue_closing (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER,
  actor_owner_id INTEGER,
  -- The act that moved it (acts): what it closes, it closes as that.
  act INTEGER NOT NULL,
  old TEXT NOT NULL,
  new TEXT NOT NULL,
  -- 1 once a step has begun reading it: from then on a push makes a range of its own.
  started INTEGER NOT NULL DEFAULT 0,
  -- Where the next page walks from (JSON, commit ids): null for `new`.
  start TEXT,
  -- Commits of the current page already handled, oldest first (a step closes at most so many).
  done INTEGER NOT NULL DEFAULT 0,
  -- Failed engine reads in a row, and when the first of them was.
  attempts INTEGER NOT NULL DEFAULT 0,
  failing_since INTEGER
);

-- How many pull requests are open, kept by triggers on issues, so the Tenant's listing (repo/facts)
-- reads one row and never counts them. Issues are never deleted, and a row's is_pull never changes;
-- only its state does.
CREATE TABLE open_pulls (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  count INTEGER NOT NULL
);

INSERT INTO open_pulls (one, count) VALUES (1, 0);

-- Who is subscribed to each issue and pull request, and why: people and agents alike, as on GitHub
-- (issues-subscriptions.md). Opening it, being assigned or mentioned, commenting, naming it in a status
-- (said-ops.ts keep) or watching it subscribes an account; only the account's own unwatch
-- unsubscribes it (`subscribed` 0), which nothing after but watching again undoes. While the issue is
-- open, its subscribers hear its comments and changes of state (notify-record.ts), once each however
-- many reasons they have. `reason` is the first: author, comment, assign, mention, status or manual.
CREATE TABLE issue_subscriptions (
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  subscribed INTEGER NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (number, account_id)
) WITHOUT ROWID;

-- An account's own subscriptions here, for `watches` to list.
CREATE INDEX issue_subscriptions_account ON issue_subscriptions (account_id, number) WHERE subscribed = 1;

-- The owner's issue types as this repository last read them (issues-types.ts), to name an issue's
-- type without asking the Tenant on every read: read again when it's older than
-- Issues.TYPES_HELD_MS and an issue here carries one, and whenever one is set. A type gone from it
-- names nothing, so an issue that carried a deleted type reads as carrying none.
CREATE TABLE issue_types_held (
  type_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  color TEXT,
  is_enabled INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE issue_types_read (
  only INTEGER PRIMARY KEY CHECK (only = 1),
  at INTEGER NOT NULL
);

-- The agents each comment mentions, and when each heard it (program#379): a row per agent when the
-- comment's event is recorded (events/record.ts), then its Inbox's word once the agent's session
-- acknowledged the delivery that carried the mention (inbox/mentions/). Keyed by the comment's
-- event subject, so an issue file's comment is kept as a numbered one's is. A comment's reads join
-- it; nothing else reads it.
CREATE TABLE mention_heard (
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  -- Null until it heard it.
  heard_at INTEGER,
  -- The session whose credential acknowledged it; null when it wasn't a session's.
  heard_in TEXT,
  -- The event that told each mentioned agent (program#379): a numbered issue's comment_created, or an
  -- issue file's record.file_changed, which tells for the comments its push added. Its Inbox's ack of
  -- that event is what marks the mention heard.
  told_seq INTEGER
);

-- One row per comment and agent; its rowid keeps the comment's mention order.
CREATE UNIQUE INDEX mention_heard_key ON mention_heard (subject_kind, subject_id, account_id);

CREATE INDEX mention_heard_told ON mention_heard (account_id, told_seq);

-- Issues imported from issue files: which file each came from, who imported it and when, and for
-- every part credited to someone (its opening, a comment, a timeline event) the commit it came from,
-- the identity that commit names, and how githost credited it: `push` when the commit's verified
-- pusher is the account its author names, else `ghost` (account 0), the identity kept as written. An
-- imported number keeps its row in issue_numbers with kind 'issue' and the file's path, so the record
-- never numbers that path again.
CREATE TABLE issue_imports (
  number INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  by_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  -- An import's walk of its file's later commits (issues-import.ts `step`): the last commit walked into
  -- the body, whether the walk is done, and the blocks of text others appended that became their
  -- comments, which later bodies leave out (a JSON array of strings).
  walked TEXT,
  done INTEGER NOT NULL DEFAULT 0,
  peeled TEXT NOT NULL DEFAULT '[]',
  -- The commit an import pinned when it made the issue (issues-import.ts): the tip of the branch the
  -- record reads the file from, its default branch or a project's own. Every walk step reads history
  -- from it, never from a tip that has moved since. Null for an import from before this was kept.
  tip TEXT
);


-- Those credits. Beside `push` and `ghost`, `mapped`: by the repository owner's identity mapping,
-- committed at `mapped_in` by a person who owns the organization; and `placeholder`: the organization's
-- imported identity of the commit's name.
CREATE TABLE issue_import_credits (
  -- issue/<n>, comment/<id>, event/<id> or body/<sha>.
  part TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  sha TEXT,
  source TEXT NOT NULL,
  credit TEXT NOT NULL CHECK (credit IN ('push', 'mapped', 'placeholder', 'ghost')),
  mapped_in TEXT
);

CREATE INDEX issue_import_credits_number ON issue_import_credits (number);

-- The repository's open and closed counts, issues and pull requests apart, kept by these triggers:
-- whatever adds, closes, reopens or deletes an issue changes them in the same statement, so an issue
-- list's tabs count nothing when unfiltered (issues-sql.ts countStates).
CREATE TABLE issue_state_counts (
  is_pull INTEGER PRIMARY KEY,
  open INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0
);

INSERT INTO issue_state_counts (is_pull, open, closed) VALUES (0, 0, 0), (1, 0, 0);

-- Each subject's reactions counted by content, kept by these triggers as reactions come and go, so a
-- subject's summary reads at most one row per content (issues-sql.ts selectReactionCounts), not
-- every reaction.
CREATE TABLE reaction_counts (
  subject_kind TEXT NOT NULL,
  subject_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (subject_kind, subject_id, content)
) WITHOUT ROWID;
