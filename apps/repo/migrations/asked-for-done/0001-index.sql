-- The goals that are done, by who set each and when it was called done: Home lists for somebody what they asked for
-- themselves, whichever agent it was given to (githost#1154).
--
-- A query repeats the condition and the expression as written here, or SQLite doesn't use the index.
CREATE INDEX job_done_by ON job (set_by, json_extract(called, '$.at')) WHERE state = 'done';
