-- Of a session whose codespace was deleted: what went with the disk (codespace-deleted.ts's DeletedWith, as JSON). Null
-- for any other.
ALTER TABLE Session ADD COLUMN deletedWith TEXT;
