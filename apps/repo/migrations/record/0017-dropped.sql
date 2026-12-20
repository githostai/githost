-- The record aspect, version 17: githost reads no file for a status or a plan (githost/githost#417),
-- so the record pass and all it kept go: the summary and its projects, the index issue files left,
-- and the pass's own bookkeeping. A queued record/compute would be held and logged for good
-- (@githost/lib queue.ts, a type the code doesn't know), so any a deploy finds goes too.
-- None is ever a step of a queue/group row: only a push's receive makes groups, of what's due at once, and
-- it armed a pass 1.5 s later.
DELETE FROM actor_queue WHERE type LIKE 'record/%';
DROP TABLE record_meta;
DROP TABLE record_summary;
DROP TABLE record_projects;
DROP TABLE record_files;
DROP TABLE record_files_next;
DROP TABLE record_history;
DROP TABLE record_comment_ids;
DROP TABLE record_noted;
DROP TABLE record_renames;
DROP TABLE record_assigned;
DROP TABLE record_workers;
