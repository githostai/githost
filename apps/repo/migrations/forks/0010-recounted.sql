-- Every repository with forks has had its count checked (migration 9), so the mark that asked for it goes.
ALTER TABLE fork_count DROP COLUMN recounted;
