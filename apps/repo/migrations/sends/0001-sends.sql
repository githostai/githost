-- What was made from each box that carried an id, so the same box sent again makes nothing twice
-- (githost#787). The id is its author's alone: another's means nothing to them. Kept as long as the
-- repository: a draft may be sent again days later, and clearing rows out would need an index of its own,
-- a second row written for every send. WITHOUT ROWID, so a send writes one row and not two.
CREATE TABLE sends (
  author_id INTEGER NOT NULL,
  id TEXT NOT NULL,
  -- What it made; 'withdrawn' for a send its author was told made nothing, so one that arrives late doesn't.
  kind TEXT NOT NULL,
  -- The issue or pull request it's on, or is; 0 for one withdrawn, as are the rest.
  number INTEGER NOT NULL,
  -- The comment's or the review's id; an issue's is its number.
  made INTEGER NOT NULL,
  -- The SHA-256 of its words as they were sent, in hex: what they've been edited to since doesn't count.
  said TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (author_id, id)
) WITHOUT ROWID;
