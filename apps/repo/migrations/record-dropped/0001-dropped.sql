-- githost reads no file for a status or a plan (githost/githost#417), so the record pass and all it
-- kept go: the summary and its projects, the index issue files left, and the pass's own bookkeeping.
-- A queued record/compute would be held and logged for good (@githost/lib queue.ts, a type the code
-- doesn't know), so any a deploy finds goes too. None is ever a step of a queue/group row: only a
-- push's receive makes groups, of what's due at once, and it armed a pass 1.5 s later.
-- An aspect of its own, and IF EXISTS, since an object can hold record versions from a history main
-- doesn't have: it would skip a record/17, and may lack one of these tables.
DELETE FROM actor_queue WHERE type LIKE 'record/%';
DROP TABLE IF EXISTS record_meta;
DROP TABLE IF EXISTS record_summary;
DROP TABLE IF EXISTS record_projects;
DROP TABLE IF EXISTS record_files;
DROP TABLE IF EXISTS record_files_next;
DROP TABLE IF EXISTS record_history;
DROP TABLE IF EXISTS record_comment_ids;
DROP TABLE IF EXISTS record_noted;
DROP TABLE IF EXISTS record_renames;
DROP TABLE IF EXISTS record_assigned;
DROP TABLE IF EXISTS record_workers;
