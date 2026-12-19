-- One row fewer for each event: AUTOINCREMENT writes sqlite_sequence on every insert. A seq is still
-- never used twice, since a reader's cursor and the feed's head are seqs: an insert takes the one after
-- the newest held, or after high_seq, which is written only when events go (feed-sql.ts).
ALTER TABLE feed_window ADD COLUMN high_seq INTEGER NOT NULL DEFAULT 0;
INSERT INTO feed_window (id, low_seq, low_at, high_seq)
  SELECT 1, 0, 0, seq FROM sqlite_sequence WHERE name = 'feed_events'
  ON CONFLICT (id) DO UPDATE SET high_seq = excluded.high_seq;
CREATE TABLE feed_events_9 (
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
INSERT INTO feed_events_9 (seq, at, repo_id, actor_id, kind, payload, involved, subject_kind, subject_id, title)
  SELECT seq, at, repo_id, actor_id, kind, payload, involved, subject_kind, subject_id, title
  FROM feed_events ORDER BY seq;
DROP TABLE feed_events;
ALTER TABLE feed_events_9 RENAME TO feed_events;
CREATE INDEX feed_events_repo ON feed_events (repo_id, seq);
CREATE INDEX feed_events_actor ON feed_events (actor_id, seq);
CREATE INDEX feed_events_posted ON feed_events (repo_id, subject_kind, subject_id)
  WHERE kind IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted');
