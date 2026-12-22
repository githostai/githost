-- When the agent's Inbox wakes it again if nothing takes what waits (ms), as its last wake said: null once
-- something did, or where that wake was the last it tries.
ALTER TABLE Session ADD COLUMN wakeAgainAt INTEGER;
