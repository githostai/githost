-- Updating a computer's githost-runner from its page (githost#1177): whether it can by itself, when its person last
-- asked (ms; null once it has said how that went), and how the last ones went (JSON, newest first, UPDATES_KEPT).
ALTER TABLE runner ADD COLUMN can_update INTEGER;
ALTER TABLE runner ADD COLUMN update_asked_at INTEGER;
ALTER TABLE runner ADD COLUMN updates TEXT;
