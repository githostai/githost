-- What the directory's lists show of this Project, and whether the directory has it: how many times it
-- was told since it last agreed (0: it has what's here), how many of the alarm's tries at it have
-- failed, and when the alarm tries next (projects-ops.ts tell, relist). Nothing says whether a
-- Project from before this agrees, so each is told once more.
ALTER TABLE project ADD COLUMN unlisted INTEGER NOT NULL DEFAULT 1;
ALTER TABLE project ADD COLUMN list_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project ADD COLUMN list_at INTEGER NOT NULL DEFAULT 0;
