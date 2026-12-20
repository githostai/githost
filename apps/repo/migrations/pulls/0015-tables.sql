-- The pulls aspect. Principals are account ids. A pull request's title, body, labels, state and
-- conversation are its issue part (the issues aspect, same number).

-- Id sequences shared by a table and its pending (draft) twin, so a pending review and its
-- comments keep their ids when submitted, as on GitHub, while drafts stay in tables nothing else
-- reads.
CREATE TABLE pull_sequences (
  name TEXT PRIMARY KEY CHECK (name IN ('review', 'review-comment')),
  last INTEGER NOT NULL
) WITHOUT ROWID;

INSERT INTO pull_sequences (name, last) VALUES ('review', 0), ('review-comment', 0);

CREATE TABLE pulls (
  number INTEGER PRIMARY KEY,
  head_ref TEXT NOT NULL,
  head_oid TEXT NOT NULL,
  -- This repository, or the fork the head is in.
  head_repo_id INTEGER NOT NULL,
  -- When the fork holding the head was deleted; the head stays at refs/pull/<n>/head.
  head_gone_at INTEGER,
  base_ref TEXT NOT NULL,
  base_oid TEXT NOT NULL,
  draft INTEGER NOT NULL DEFAULT 0,
  maintainer_can_modify INTEGER NOT NULL DEFAULT 0,
  -- 1 at opening, one more each time the head moves (pull_revisions).
  revision INTEGER NOT NULL DEFAULT 1,
  -- The act that opened it (acts).
  act INTEGER NOT NULL,
  -- The decisive verdict at the current revision: none, approved, changes_requested.
  decision TEXT NOT NULL DEFAULT 'none' CHECK (decision IN ('none', 'approved', 'changes_requested')),
  merged_at INTEGER,
  merged_by_id INTEGER,
  merged_by_owner_id INTEGER,
  merged_oid TEXT,
  merge_method TEXT,
  -- Mergeability and the diff's size, as the engine last computed them for head_oid
  -- (facts_head): stale facts read as unknown.
  facts_head TEXT,
  mergeable TEXT NOT NULL DEFAULT 'unknown' CHECK (mergeable IN ('clean', 'conflicting', 'unknown')),
  rebaseable INTEGER,
  -- Whose move it is, as JSON {kind, accounts}: the one place it's decided (PullsOps.refreshWaiting).
  waiting_on TEXT NOT NULL DEFAULT '{"kind":"reviewers","accounts":[]}',
  version INTEGER NOT NULL DEFAULT 1,
  -- A pull a push to refs/for/<branch> opened (a proposal) has no head branch. Its head_ref is ''
  -- (never a branch's name, so no push to a branch moves it) and its topic is the push's (%topic=, or
  -- -o topic=; '' without one), never NULL; a branch's pull has NULL. A later push by the same author
  -- to the same base with the same topic updates the newest open one.
  topic TEXT,
  commits INTEGER,
  additions INTEGER,
  deletions INTEGER,
  changed_files INTEGER,
  -- The commit a pull's head stands for (commit_pushes.stands_for), or the head itself: a check that
  -- changes there finds the pulls it counts for with one range of this index.
  code_oid TEXT,
  -- A closed or merged pull request whose commits a removal let go of (packs/removal-ops.ts; program
  -- design/remove-commit.md): when, or null. It keeps no commit reachable from then on (ROOTS), its
  -- review comments' and pending comments' diff hunks are cleared, and its diff reads as removed.
  let_go_at INTEGER,
  -- When a pull whose head repository was deleted came to have its head among this repository's own
  -- packs (plat-git, githost#18): a public head's packs listed here as it went, or the pull's head
  -- adopted here (forks/adopt), or found here already. From then on refs/pull/<n>/head is advertised
  -- again, as GitHub keeps it; before, git would be told of a commit this repository can't serve.
  head_kept_at INTEGER
);

CREATE INDEX pulls_head ON pulls (head_repo_id, head_ref);

CREATE INDEX pulls_head_oid ON pulls (head_oid);

CREATE INDEX pulls_base ON pulls (base_ref);

CREATE INDEX pulls_merged_oid ON pulls (merged_oid) WHERE merged_oid IS NOT NULL;

CREATE INDEX pulls_proposals ON pulls (base_ref, topic, number) WHERE topic IS NOT NULL;

CREATE INDEX pulls_code_oid ON pulls (code_oid);

-- The pull requests merged into a branch since a moment: who brought the commits a merge carried in
-- that nobody pushed here (a fork's).
CREATE INDEX pulls_merged_into ON pulls (base_ref, merged_at) WHERE merged_at IS NOT NULL;

-- Pull requests by their base's commit, so whether an id is one a pull keeps (a read by id,
-- PacksSql.selectRootsAmong over PullsSql.ROOTS) is a probe for each of its roots.
CREATE INDEX pulls_base_oid ON pulls (base_oid);

-- Every head a pull request has had.
CREATE TABLE pull_revisions (
  number INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  head_oid TEXT NOT NULL,
  base_oid TEXT NOT NULL,
  by_id INTEGER,
  by_owner_id INTEGER,
  -- The act that brought it (acts).
  act INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (number, revision)
) WITHOUT ROWID;

CREATE INDEX pull_revisions_head ON pull_revisions (head_oid);

-- Requested reviewers: an account or a team, exactly one.
CREATE TABLE pull_reviewers (
  number INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('account', 'team')),
  reviewer_id INTEGER NOT NULL,
  requested_by INTEGER,
  -- The act that asked (acts): a hook starts only an agent a writer asked.
  act INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (number, kind, reviewer_id)
) WITHOUT ROWID;

CREATE INDEX pull_reviewers_reviewer ON pull_reviewers (kind, reviewer_id, number);

-- Submitted reviews. A pending one is in pending_reviews until submitted.
CREATE TABLE reviews (
  review_id INTEGER PRIMARY KEY,
  number INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  author_relation TEXT NOT NULL,
  -- The act that gave it (acts): whose side it counts for, and what its giver could approve.
  act INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED')),
  body TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL,
  commit_oid TEXT NOT NULL,
  -- The reviewer's teams (ids) when they reviewed: code owners.
  teams TEXT NOT NULL DEFAULT '[]',
  submitted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  -- How the agents a review or a line comment mentions hear it, as judged when it was written
  -- (issues-reach.ts): JSON {"<account id>": "now" | "send"}; null when it chose nothing.
  reach TEXT,
  -- The program a person reviewed through: their personal token's name as it was then, shown as
  -- "mona via agent-programs" (githost#112). Null for what they did themselves, and for an agent's.
  author_via TEXT,
  -- The app id performed_via_github_app gives that program, the token's own random one (lib's
  -- viaAppOf); null where author_via is.
  author_via_app INTEGER
);

CREATE INDEX reviews_number ON reviews (number, review_id);

-- Comments on lines of the diff. A thread is a root comment (in_reply_to NULL) and its replies.
-- A deleted comment is a tombstone, purged after the restore window.
CREATE TABLE review_comments (
  comment_id INTEGER PRIMARY KEY,
  number INTEGER NOT NULL,
  review_id INTEGER,
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  author_relation TEXT NOT NULL,
  body TEXT NOT NULL,
  path TEXT NOT NULL,
  -- NULL once a later push outdates the line.
  line INTEGER,
  side TEXT NOT NULL CHECK (side IN ('LEFT', 'RIGHT')),
  start_line INTEGER,
  start_side TEXT CHECK (start_side IN ('LEFT', 'RIGHT')),
  commit_oid TEXT NOT NULL,
  original_commit_oid TEXT NOT NULL,
  original_line INTEGER NOT NULL,
  original_start_line INTEGER,
  diff_hunk TEXT NOT NULL DEFAULT '',
  in_reply_to INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  deleted_at INTEGER,
  deleted_by INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  -- Each review comment knows its thread's root, so a thread is one index range
  -- (PullsSql.selectThreads) and finding a comment's thread one key read, never a walk of the reply
  -- chain.
  root_id INTEGER,
  reach TEXT,
  author_via TEXT,
  author_via_app INTEGER
);

CREATE INDEX review_comments_number ON review_comments (number, comment_id);

CREATE INDEX review_comments_thread ON review_comments (in_reply_to) WHERE in_reply_to IS NOT NULL;

CREATE INDEX review_comments_deleted ON review_comments (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE INDEX review_comments_root ON review_comments (root_id, comment_id);

-- A review's own line comments, in order (GET /pulls/:n/reviews/:id/comments).
CREATE INDEX review_comments_review ON review_comments (review_id, comment_id) WHERE review_id IS NOT NULL;

-- A thread's resolution, keyed by its root comment.
CREATE TABLE review_threads (
  root_id INTEGER PRIMARY KEY,
  number INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by_id INTEGER,
  resolved_by_owner_id INTEGER,
  -- How many live comments each thread has (its root and replies), kept by every write that adds,
  -- deletes or restores a review comment, so a thread's reply count is read without walking it.
  live_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX review_threads_number ON review_threads (number, root_id);

-- GitHub's draft review: one per person per pull request, seen only by its author until submitted.
CREATE TABLE pending_reviews (
  review_id INTEGER PRIMARY KEY,
  number INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  body TEXT NOT NULL DEFAULT '',
  commit_oid TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX pending_reviews_author ON pending_reviews (number, author_id);

CREATE TABLE pending_comments (
  comment_id INTEGER PRIMARY KEY,
  review_id INTEGER NOT NULL,
  body TEXT NOT NULL,
  path TEXT NOT NULL,
  line INTEGER NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('LEFT', 'RIGHT')),
  start_line INTEGER,
  start_side TEXT CHECK (start_side IN ('LEFT', 'RIGHT')),
  commit_oid TEXT NOT NULL,
  in_reply_to INTEGER,
  diff_hunk TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX pending_comments_review ON pending_comments (review_id, comment_id);

-- Provenance: the agent sessions that produced a pull request's commits.
CREATE TABLE pull_sessions (
  number INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  attached_at INTEGER NOT NULL,
  PRIMARY KEY (number, session_id)
) WITHOUT ROWID;

-- In a fork: its branches' pull requests into other repositories of the network, so a push to the
-- branch tells each base its new head.
CREATE TABLE pull_outgoing (
  ref TEXT NOT NULL,
  base_repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  PRIMARY KEY (base_repo_id, number)
) WITHOUT ROWID;

CREATE INDEX pull_outgoing_ref ON pull_outgoing (ref);

CREATE TABLE pulls_versions (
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

CREATE INDEX pulls_versions_kept ON pulls_versions (kept_until);

-- The retention sweep's mark (queue.ts's convention). A cause (a kept version, a tombstone) sets
-- `due` and enqueues pulls/sweep only when the mark goes from unset to set; the receiver runs one
-- bounded page and sets the mark to its next due time, or clears it.
CREATE TABLE pulls_sweep (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  due INTEGER
);

INSERT INTO pulls_sweep (one, due) VALUES (1, NULL);

-- Each reviewer's standing review on a pull: their latest approval or change request, or, while
-- they have given neither, their latest comment. The review write keeps it (PullsSql.insertReview),
-- so the page reads a pull's verdicts by this index, without scanning its reviews. A dismissal
-- changes the review's own state, which the read joins.
CREATE TABLE review_verdicts (
  number INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  review_id INTEGER NOT NULL,
  PRIMARY KEY (number, author_id)
) WITHOUT ROWID;

CREATE INDEX review_verdicts_latest ON review_verdicts (number, review_id);
