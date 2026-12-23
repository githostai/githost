-- When one of the person's agents was last at work on the machine, and which (githost/githost#916): what tells their own
-- old laptop from one that shouldn't be there. Null until one is again, for a machine kept before this.
ALTER TABLE MachineAnswer ADD COLUMN usedAt INTEGER;
ALTER TABLE MachineAnswer ADD COLUMN usedBy INTEGER;
