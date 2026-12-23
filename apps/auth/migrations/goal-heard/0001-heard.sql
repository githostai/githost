-- When the agent read its goal as it is now (githost/githost#282): 0 until it has, set anew with the goal.
-- NULL: the goal was set before githost kept this, so nobody can say.
ALTER TABLE Goal ADD COLUMN heardAt INTEGER;
