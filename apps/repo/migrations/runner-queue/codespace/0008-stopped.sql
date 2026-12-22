-- When its person last stopped it, ms, until something they'd want undoes it (codespace-ops.ts stopping);
-- NULL: it isn't stopped, or it went to sleep by itself.
ALTER TABLE codespace ADD COLUMN stopped_at INTEGER;
