-- The goals people set that stopped being their agent's before they were done, by who set each and when: another took its
-- place, it was taken back, or the agent retired. Home keeps each in what somebody asked for, so that a request doesn't
-- drop out of it without a word (githost#1130). The ids from 1073741824 are agents, whose goals Home doesn't list.
--
-- A query repeats the condition as written here, or SQLite doesn't use the index.
CREATE INDEX job_left_by ON job (set_by, set_at) WHERE set_by < 1073741824 AND now = 0 AND state <> 'done';
