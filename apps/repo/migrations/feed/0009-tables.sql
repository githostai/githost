-- The feed's window (event-path.md, piece C): the oldest seq retention has kept. A cursor older
-- than it is answered 410 `cursor-gone`, never with a page that silently skips what was pruned.
CREATE TABLE feed_window (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  low_seq INTEGER NOT NULL,
  low_at INTEGER NOT NULL,
  -- feed_events has no AUTOINCREMENT, which would write sqlite_sequence on every insert. A seq is
  -- still never used twice, since a reader's cursor and the feed's head are seqs: an insert takes the one after
  -- the newest held, or after high_seq, which is written only when events go (feed-sql.ts).
  high_seq INTEGER NOT NULL DEFAULT 0
);

-- Where each ref's history was last taken back (a deletion, or a forced update): the feed's newest
-- seq then. A push event at or before it names commits its repository may have removed, so a reader
-- who can't write there gets the event without their ids. `refs/tags/` is every tag at once: a push
-- of many tags has no event for each.
CREATE TABLE feed_replaced (
  repo_id INTEGER NOT NULL,
  ref TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (repo_id, ref)
) WITHOUT ROWID;

CREATE INDEX feed_replaced_seq ON feed_replaced (seq);

-- The feed aspect: the Tenant's repositories' events, as ingest writes them (feed/event). Reads
-- come with the feed's own piece.
CREATE TABLE feed_events (
  seq INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  actor_id INTEGER,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  involved TEXT NOT NULL,
  subject_kind TEXT,
  subject_id TEXT,
  title TEXT
);

CREATE INDEX feed_events_repo ON feed_events (repo_id, seq);

CREATE INDEX feed_events_actor ON feed_events (actor_id, seq);

CREATE INDEX feed_events_posted ON feed_events (repo_id, subject_kind, subject_id)
  WHERE kind IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted');
