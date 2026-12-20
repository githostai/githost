-- How many globs the repository's watches hold, over every watcher: one row, counted here from the globs
-- already held (none: no row), then kept by triggers, so a watch's write checks the repository's cap
-- (Watches.REPO_GLOBS) without counting them all.
CREATE TABLE watch_glob_count (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  globs INTEGER NOT NULL
);

INSERT INTO watch_glob_count (one, globs)
SELECT 1, COUNT(*) FROM watch_globs HAVING COUNT(*) > 0;

CREATE TRIGGER watch_glob_count_ai AFTER INSERT ON watch_globs BEGIN
  INSERT INTO watch_glob_count (one, globs) VALUES (1, 1)
  ON CONFLICT (one) DO UPDATE SET globs = globs + 1;
END;

CREATE TRIGGER watch_glob_count_ad AFTER DELETE ON watch_globs BEGIN
  UPDATE watch_glob_count SET globs = globs - 1 WHERE one = 1;
END;
