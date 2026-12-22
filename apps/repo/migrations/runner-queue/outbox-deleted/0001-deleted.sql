-- With the end of a session whose codespace was deleted: what went with the disk (codespace-deleted.ts's DeletedWith, as
-- JSON). Null for any other move.
ALTER TABLE outbox ADD COLUMN deleted TEXT;
