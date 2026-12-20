-- When an item last moved: its Status last really changed, to none included, or its issue or pull
-- request last closed or reopened. Null until it does.
ALTER TABLE items ADD COLUMN moved_at INTEGER;
