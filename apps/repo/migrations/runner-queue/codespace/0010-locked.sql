-- Whether it's locked, as its person's Account last said: only what githost keeps of it brings its machine up
-- (boot-actor.ts). And when that last ended, ms, which the ends that waited count their time from.
ALTER TABLE codespace ADD COLUMN locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1));
ALTER TABLE codespace ADD COLUMN unlocked_at INTEGER;
