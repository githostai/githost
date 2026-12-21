-- What a session between turns still has going of its own, as its plugin said at the turn's end: 'started'
-- (a build, a server or a time it set to look again), else null. Cleared by the next turn's start.
ALTER TABLE Session ADD COLUMN activityWaits TEXT;
-- When it set itself to look again, ms since the epoch; null when it didn't.
ALTER TABLE Session ADD COLUMN activityWakeAt INTEGER;
