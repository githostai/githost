-- How many watches here answer once (watches.thing set), over every watcher: one row, counted here from
-- those already held (none: no row), then kept by triggers, so a once watch's write checks the
-- repository's cap (Watches.ONCE_REPO) without counting them all.
CREATE TABLE watch_once_count (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  watches INTEGER NOT NULL
);

INSERT INTO watch_once_count (one, watches)
SELECT 1, COUNT(*) FROM watches WHERE thing IS NOT NULL HAVING COUNT(*) > 0;

CREATE TRIGGER watch_once_count_ai AFTER INSERT ON watches WHEN NEW.thing IS NOT NULL BEGIN
  INSERT INTO watch_once_count (one, watches) VALUES (1, 1)
  ON CONFLICT (one) DO UPDATE SET watches = watches + 1;
END;

CREATE TRIGGER watch_once_count_ad AFTER DELETE ON watches WHEN OLD.thing IS NOT NULL BEGIN
  UPDATE watch_once_count SET watches = watches - 1 WHERE one = 1;
END;

-- A watch replaced from paths to a thing, or back.
CREATE TRIGGER watch_once_count_au AFTER UPDATE OF thing ON watches
WHEN (OLD.thing IS NULL) <> (NEW.thing IS NULL) BEGIN
  INSERT INTO watch_once_count (one, watches) VALUES (1, 1)
  ON CONFLICT (one) DO UPDATE SET
    watches = watches + CASE WHEN NEW.thing IS NULL THEN -1 ELSE 1 END;
END;
