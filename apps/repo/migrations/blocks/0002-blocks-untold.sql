-- Whose block the directory hasn't been told of as it is now (githost/githost#1176): a mark for each account blocked or
-- unblocked since, whichever way it happened. `n` goes up with every change, so a mark that changes while it's being told
-- stays. Everybody blocked before this starts untold, and is told when the object next wakes. Dropping `blocks` drops
-- these triggers with it, and the directory would hear of no change again: a migration that rebuilds that table makes
-- them again.
CREATE TABLE blocks_untold (
  blocked_id INTEGER PRIMARY KEY,
  n INTEGER NOT NULL
) STRICT;
INSERT INTO blocks_untold (blocked_id, n) SELECT blocked_id, 1 FROM blocks;

CREATE TRIGGER blocks_untold_ai AFTER INSERT ON blocks BEGIN
  INSERT INTO blocks_untold (blocked_id, n) VALUES (new.blocked_id, 1)
    ON CONFLICT (blocked_id) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER blocks_untold_ad AFTER DELETE ON blocks BEGIN
  INSERT INTO blocks_untold (blocked_id, n) VALUES (old.blocked_id, 1)
    ON CONFLICT (blocked_id) DO UPDATE SET n = n + 1;
END;
