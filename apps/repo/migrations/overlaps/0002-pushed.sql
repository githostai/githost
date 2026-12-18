-- Pushes write their branch's row (MECHANISMS.md §5): pushed_at is when its branch last moved, and
-- the synchronous reads (a push's `remote:` line, commit_files, the overlaps tool, a hook's e.work)
-- read the PAGE most recently pushed open branches through overlap_branches_pushed. The check run
-- still pages through every row by ref.
ALTER TABLE overlap_branches ADD COLUMN pushed_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX overlap_branches_pushed ON overlap_branches (pushed_at DESC);
