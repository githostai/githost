-- How the yes was said: the id of the person's own full-access token it came on, or null for a person signed in
-- themselves. It goes on the computer's list's record (RunnerAllowedChange.through) as the computer collects.
ALTER TABLE ComputerJoin ADD COLUMN addedThrough TEXT;
