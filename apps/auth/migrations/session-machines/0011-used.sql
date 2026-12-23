-- Which of the person's agents were at work on the machine, and when each last was (githost/githost#916): what tells their
-- own old laptop from one that shouldn't be there, and whose tokens to end if it's that. JSON, [{agentId, at}], the latest
-- first: it's read whole with its machine, and written whole in that row's one write.
ALTER TABLE MachineAnswer ADD COLUMN used TEXT NOT NULL DEFAULT '[]';
-- 1 while `used` has every agent there's been: not for a machine kept before this, nor once an agent was let go to make room.
ALTER TABLE MachineAnswer ADD COLUMN usedAll INTEGER NOT NULL DEFAULT 0;
