-- The search of agents' present goals, and the issues those named (0001), as releases before 0002 kept them. 0002 left them
-- for one release, so that the one before could run again. Nothing has read or written them since: job and job_words have
-- all they held, and more.
DROP TABLE asked_for;
DROP TABLE asked_for_issue;
