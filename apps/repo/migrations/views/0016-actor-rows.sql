-- Three rows for each act an agent's home keeps, not six. The table is its key, in the order an
-- agent's activity is read (newest by at, tenant_id, seq), so it needs no second key and no index by
-- time. An event's `at` never changes, so a resend meets the same key. Retention finds what's old one
-- account at a time (views-sql.ts pruneActed), so the index by time alone goes too.
CREATE TABLE actor_feed_16 (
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
INSERT INTO actor_feed_16 (account_id, at, tenant_id, seq, repo_id, kind, payload, subject_kind, subject_id, title)
  SELECT account_id, at, tenant_id, seq, repo_id, kind, payload, subject_kind, subject_id, title
  FROM actor_feed ORDER BY account_id, at, tenant_id, seq;
DROP TABLE actor_feed;
ALTER TABLE actor_feed_16 RENAME TO actor_feed;
CREATE INDEX actor_feed_kind ON actor_feed (account_id, kind, at, tenant_id, seq);
CREATE INDEX actor_feed_repo ON actor_feed (account_id, repo_id, at);
CREATE INDEX actor_feed_posted ON actor_feed (account_id, repo_id, subject_kind, subject_id)
  WHERE kind IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted');

-- The outbox to each home, at one row an item in and one out. The table is its key. What's acked is
-- deleted, so the rows there are what's left to send and `acked` said nothing more; and the queue joins
-- a views/deliver to one like it waiting, so `due_at` said nothing more either.
CREATE TABLE views_out_16 (
  home INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  item TEXT NOT NULL,
  PRIMARY KEY (home, seq)
) WITHOUT ROWID;
INSERT INTO views_out_16 (home, seq, item) SELECT o.home, o.seq, o.item FROM views_out o
  JOIN views_cursor c ON c.home = o.home WHERE o.seq > c.acked;
DROP TABLE views_out;
ALTER TABLE views_out_16 RENAME TO views_out;
ALTER TABLE views_cursor DROP COLUMN acked;
ALTER TABLE views_cursor DROP COLUMN due_at;
