-- A deleted Project keeps all it holds until it can no longer be restored (githost/githost#885): when it was
-- deleted and by whom (JSON, as the creator is), null for one that's there. `ending` is 1 once it's going for
-- good, asked for or its time being over: the alarm then empties the object, and nothing brings it back.
ALTER TABLE project ADD COLUMN deleted_at INTEGER;
ALTER TABLE project ADD COLUMN deleted_by TEXT;
ALTER TABLE project ADD COLUMN ending INTEGER NOT NULL DEFAULT 0;
