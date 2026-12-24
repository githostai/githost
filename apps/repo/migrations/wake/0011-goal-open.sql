-- Whether the agent had a goal it hadn't said was done when its session last slept (githost#1039): then
-- somebody merging its pull request wakes it. auth says so with each sleep.
ALTER TABLE wake ADD COLUMN goal_open INTEGER NOT NULL DEFAULT 0;
