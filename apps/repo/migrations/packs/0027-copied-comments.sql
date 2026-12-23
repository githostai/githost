-- How many comments copied from GitHub still have diff text once a removal has looked at them, after the ones
-- written here. Null until it comes to them. Most are on commits that were never here, so nothing can tell
-- whether one quotes what was removed.
ALTER TABLE commit_removals ADD COLUMN comments_copied INTEGER;
