-- What there is to try (githost/githost#716): for an issue closed as done here, the link its agent left
-- for whoever wants to use the work, kept 9 days, so Home can offer it. One an issue, rewritten as the
-- comment that made it changes. Written from the `offers` on the repository's `review/upsert` event; an
-- `issues.reopened`, or a close as not planned, takes it away.
CREATE TABLE offers (
  repo_id INTEGER NOT NULL,
  issue INTEGER NOT NULL,
  -- The issue's title when it closed, and who opened it: their own are shown to them first.
  title TEXT NOT NULL,
  opened_by INTEGER NOT NULL,
  closed_at INTEGER NOT NULL,
  -- The agent whose comment it is, which could write in the repository when the issue closed.
  author_id INTEGER NOT NULL,
  words TEXT NOT NULL,
  -- A path on this githost, or an https address.
  href TEXT NOT NULL,
  -- The comment's first picture and what it shows, where it has one: a picture stored on this githost.
  image TEXT,
  image_alt TEXT,
  PRIMARY KEY (repo_id, issue)
);
-- Home's newest and the 9-day prune, both by when each closed.
CREATE INDEX offers_closed ON offers (closed_at);
-- Home's newest of those the reader opened.
CREATE INDEX offers_opened ON offers (opened_by, closed_at);
