-- The pulls aspect, version 17: how many reviews and line comments each pull request has, kept, so
-- reading a pull request (and each one in a list) reads one row for both, however long its
-- conversation (#220). A dismissed review and a deleted comment don't count. Derived: triggers keep
-- it, so no write path leaves one out, and a restore makes it again as it puts the rows back. A pull
-- request with neither, ever, has no row.
CREATE TABLE pull_review_counts (
  number INTEGER PRIMARY KEY,
  reviews INTEGER NOT NULL DEFAULT 0,
  comments INTEGER NOT NULL DEFAULT 0
);

INSERT INTO pull_review_counts (number, reviews, comments)
  SELECT number, SUM(reviews), SUM(comments) FROM (
    SELECT number, 1 AS reviews, 0 AS comments FROM reviews WHERE state <> 'DISMISSED'
    UNION ALL
    SELECT number, 0, 1 FROM review_comments WHERE deleted_at IS NULL
  ) GROUP BY number;

CREATE TRIGGER pull_review_counts_review_ai AFTER INSERT ON reviews WHEN new.state <> 'DISMISSED' BEGIN
  INSERT INTO pull_review_counts (number, reviews) VALUES (new.number, 1)
    ON CONFLICT (number) DO UPDATE SET reviews = reviews + 1;
END;

CREATE TRIGGER pull_review_counts_review_ad AFTER DELETE ON reviews WHEN old.state <> 'DISMISSED' BEGIN
  UPDATE pull_review_counts SET reviews = reviews - 1 WHERE number = old.number;
END;

-- Dismissed, or a dismissal undone.
CREATE TRIGGER pull_review_counts_review_au AFTER UPDATE OF state ON reviews
  WHEN (old.state = 'DISMISSED') <> (new.state = 'DISMISSED') BEGIN
  INSERT INTO pull_review_counts (number, reviews) VALUES (new.number, new.state <> 'DISMISSED')
    ON CONFLICT (number) DO UPDATE SET reviews = reviews + (CASE WHEN new.state = 'DISMISSED' THEN -1 ELSE 1 END);
END;

CREATE TRIGGER pull_review_counts_comment_ai AFTER INSERT ON review_comments WHEN new.deleted_at IS NULL BEGIN
  INSERT INTO pull_review_counts (number, comments) VALUES (new.number, 1)
    ON CONFLICT (number) DO UPDATE SET comments = comments + 1;
END;

CREATE TRIGGER pull_review_counts_comment_ad AFTER DELETE ON review_comments WHEN old.deleted_at IS NULL BEGIN
  UPDATE pull_review_counts SET comments = comments - 1 WHERE number = old.number;
END;

-- Deleted, or a deletion undone. A purge later takes the tombstone, which no longer counts.
CREATE TRIGGER pull_review_counts_comment_au AFTER UPDATE OF deleted_at ON review_comments
  WHEN (old.deleted_at IS NULL) <> (new.deleted_at IS NULL) BEGIN
  INSERT INTO pull_review_counts (number, comments) VALUES (new.number, new.deleted_at IS NULL)
    ON CONFLICT (number) DO UPDATE SET comments = comments + (CASE WHEN new.deleted_at IS NULL THEN 1 ELSE -1 END);
END;
