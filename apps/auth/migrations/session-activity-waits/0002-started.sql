-- What it has going, for a line that says so: JSON {count, kind?, since?} (started.ts), null when its plugin
-- didn't say. Never a task's own words, which are the conversation's.
ALTER TABLE Session ADD COLUMN activityStarted TEXT;
