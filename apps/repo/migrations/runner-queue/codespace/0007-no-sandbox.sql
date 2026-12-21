-- Claude Code's sandbox no longer holds a codespace's starts, and githostd no longer reports why it can't start
-- there (program#474): a codespace runs agents as a laptop does.
ALTER TABLE codespace DROP COLUMN sandbox_refused;
